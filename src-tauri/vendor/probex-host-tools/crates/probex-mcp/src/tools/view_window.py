# SPDX-License-Identifier: BSD-3-Clause
"""Render ProbeX view layouts and normalized samples in a standalone Tk window."""
import json
import math
import os
import queue
import sys
import threading
import time
from collections import deque
from functools import lru_cache
from typing import NamedTuple

try:
    from PIL import Image, ImageDraw, ImageTk
except ImportError:
    Image = None

REFRESH_MS = 16


class Palette(NamedTuple):
    background: str
    card: str
    grid: str
    text: str
    muted: str
    control: str
    alert: str
    channels: tuple


PALETTES = {
    "light": Palette("#e7edf0", "#f9fbfc", "#c3cfd6", "#172b36", "#465e6b", "#dae4e9", "#973b21",
                     ("#007785", "#965500", "#427224", "#4a53a2", "#973f64", "#76600c", "#257055", "#506775")),
    "dark": Palette("#171b1e", "#22282c", "#39444a", "#f0f2f2", "#acb7bb", "#39444a", "#ffc45c",
                    ("#66dbe9", "#ffc45c", "#aadc76", "#9cadff", "#f19db8", "#e7de75", "#97cba8", "#c4ced1")),
}
FONT = "Noto Sans CJK SC"
MONO = "DejaVu Sans Mono"
HEIGHTS = {"gauge": 192, "number": 108, "progress": 110, "status": 98, "bars": 192, "table": 186}
TITLES = {"bars": "柱状图", "trend": "趋势", "waveform": "波形", "digital": "数字时序", "xy": "XY 曲线",
          "table": "读数表", "timeline": "调度轨迹", "events": "事件", "call_stack": "调用栈", "exception": "异常分析"}


@lru_cache(maxsize=128)
def luminance(color):
    rgb = [int(color[index:index+2], 16) / 255 for index in (1, 3, 5)]
    linear = [c/12.92 if c <= 0.04045 else ((c+0.055)/1.055)**2.4 for c in rgb]
    return sum(weight * component for weight, component in zip((0.2126, 0.7152, 0.0722), linear))


def contrast(color, background):
    darker, lighter = sorted((luminance(color), luminance(background)))
    return (lighter+0.05)/(darker+0.05)


def fmt(value):
    if value is None:
        return "—"
    return f"{value:.5g}" if abs(value) >= 10000 or 0 < abs(value) < 0.01 else f"{value:,.2f}".rstrip("0").rstrip(".")


def fraction(value, bounds):
    low, high = bounds
    return min(1.0, max(0.0, (value - low) / (high - low)))


def sample_gap(previous, row):
    if previous is None:
        return False
    stream = row.get("stream")
    return (row["seq"] != previous["seq"] + 1 or stream != previous.get("stream")
            or (stream is None and row["window"] != previous["window"]))


def plot_bins(rows, start, span, left, width):
    bins = []
    previous = None
    previous_pixel = None
    for row in rows:
        x = left + (row["t_ms"]-start)*width/span
        pixel = int(x)
        gap = sample_gap(previous, row)
        if pixel != previous_pixel or gap:
            bins.append((gap, []))
        bins[-1][1].append((x, row["values"]))
        previous, previous_pixel = row, pixel
    return bins


def plot_envelope(bins, index):
    for gap, entries in bins:
        values = [row[index] for _, row in entries]
        indices = range(len(values))
        # Preserve both extrema in timestamp order. Retain every point in a
        # column containing missing values so its discontinuities stay visible.
        if len(values) > 4 and None not in values:
            indices = sorted({0, len(values)-1, values.index(min(values)), values.index(max(values))})
        for point in indices:
            yield entries[point][0], values[point], gap and point == 0


class Widget:
    def __init__(self, parent, spec, signals, palette):
        self.kind = spec["kind"]
        self.series = [signals[k] for k in spec["signals"]]
        self.title = spec["title"] or (self.series[0][1]["label"] if len(self.series) == 1 else TITLES.get(self.kind, ""))
        self.span = spec["window_ms"] or {"waveform": 40, "digital": 1000, "xy": 200}.get(self.kind, 5000)
        height = max(HEIGHTS.get(self.kind, 222), 56 + 21 * len(self.series)) if self.kind == "table" else HEIGHTS.get(self.kind, 222)
        self.canvas = tk.Canvas(parent, height=height, width=10, highlightthickness=1)
        self.set_palette(palette)

    def set_palette(self, palette):
        self.palette = palette
        self.canvas.configure(bg=palette.card, highlightbackground=palette.grid)

    def text(self, x, y, value, size=11, color=None, anchor="w", mono=False, bold=False):
        pixel_size = -round(size * 1.23)
        self.canvas.create_text(x, y, text=str(value), fill=color or self.palette.text, anchor=anchor,
                                font=(MONO if mono else FONT, pixel_size, "bold" if bold else "normal"))

    def draw(self, history, data):
        c = self.canvas
        w, h = c.winfo_width(), c.winfo_height()
        if w < 100:
            return
        c.delete("all")
        self.text(16, 24, self.title, 12, bold=True)
        latest = [history[-1]["values"][i] if history else None for i, _ in self.series]
        if self.kind in ("number", "gauge", "progress", "status"):
            self.scalar(w, h, latest[0], self.series[0][1])
        elif self.kind == "bars":
            self.bars(w, h, latest)
        elif self.kind == "table":
            for line, ((_, signal), value) in enumerate(zip(self.series, latest)):
                y = 51 + 21 * line
                self.text(16, y, signal["label"], 10, self.palette.muted)
                self.text(w-16, y, f"{fmt(value)} {signal['unit']}", 10, self.ink(self.color(signal)), "e", mono=True)
        elif self.kind in ("trend", "waveform", "digital", "xy"):
            self.plot(w, h, history)
        elif self.kind in ("timeline", "events"):
            self.trace(w, h, data)
        else:
            self.debug(w, data.get("snapshot"))

    def color(self, signal):
        return signal["color"] or self.palette.channels[signal["index"] % len(self.palette.channels)]

    def ink(self, color):
        return color if contrast(color, self.palette.card) >= 4.5 else self.palette.text

    def scalar(self, w, h, value, signal):
        c = self.canvas
        color = self.color(signal)
        unit = signal["unit"]
        if self.kind == "status":
            active = value is not None and value != 0
            c.create_oval(18, 54, 32, 68, fill=color if active else self.palette.muted, outline=self.palette.muted)
            self.text(42, 61, ("有效" if active else "关闭") if value is not None else "等待读数", 14)
        elif self.kind == "gauge":
            x, y = w/2, h-62
            radius = min(80, y-42, w*0.40)
            for tick in range(11):
                angle = math.radians(150 + tick*24)
                c.create_line(x + (radius-9)*math.cos(angle), y + (radius-9)*math.sin(angle),
                              x + radius*math.cos(angle), y + radius*math.sin(angle), fill=self.palette.muted)
            for i, anchor in [(0, "w"), (1, "e")]:
                self.text(x + (radius+8)*(-1 if i == 0 else 1), y+22, fmt(signal["range"][i]), 9, self.palette.muted, anchor, mono=True)
            if value is not None:
                part = fraction(value, signal["range"])
                angle = math.radians(150 + 240*part)
                c.create_arc(x-radius, y-radius, x+radius, y+radius, start=210, extent=-240*part,
                             style="arc", width=3, outline=color)
                c.create_line(x, y, x + (radius-15)*math.cos(angle), y + (radius-15)*math.sin(angle), fill=color, width=3)
            c.create_oval(x-4, y-4, x+4, y+4, fill=self.palette.text, outline="")
            self.text(x, y+32, fmt(value), 18, self.ink(color), "center", mono=True, bold=True)
            self.text(x, y+50, unit, 9, self.palette.muted, "center")
        else:
            self.text(16, 61, fmt(value), 22, self.ink(color), mono=True, bold=True)
            self.text(w-16, 63, unit, 11, self.palette.muted, "e")
            if self.kind == "progress":
                c.create_rectangle(16, h-24, w-16, h-16, fill=self.palette.grid, width=0)
                if value is not None:
                    c.create_rectangle(16, h-24, 16+(w-32)*fraction(value, signal["range"]), h-16, fill=color, width=0)
            elif value is not None:
                c.create_rectangle(16, h-23, 41, h-18, fill=color, outline="")

    def bounds(self):
        return min(s["range"][0] for _, s in self.series), max(s["range"][1] for _, s in self.series)

    def bars(self, w, h, values):
        c = self.canvas
        bounds = self.bounds()
        base = h-40
        height = base-54
        step = (w-40) / len(self.series)
        zero = base - fraction(0, bounds)*height
        c.create_line(16, zero, w-16, zero, fill=self.palette.grid)
        for j, ((_, s), value) in enumerate(zip(self.series, values)):
            x = 20 + (j+0.5)*step
            half = min(26, step*0.30)
            if value is not None:
                y = base - fraction(value, bounds)*height
                c.create_rectangle(x-half, min(y, zero), x+half, max(y, zero), fill=self.color(s), width=0)
            self.text(x, h-26, s["label"], 9, self.palette.muted, "center")
            self.text(x, h-11, fmt(value), 9, anchor="center", mono=True)
        self.text(w-16, 24, self.series[0][1]["unit"], 9, self.palette.muted, "e")

    def plot(self, w, h, history):
        c = self.canvas
        left, top, right, bottom = 62, 58, w-20, h-32
        is_xy = self.kind == "xy"
        end = history[-1]["t_ms"] if history else self.span
        start = end-self.span
        y_bounds = (0, 1) if self.kind == "digital" else self.series[-1][1]["range"] if is_xy else self.bounds()
        x_bounds = self.series[0][1]["range"] if is_xy else (start, end)
        # Supersample the measured polyline without moving its vertices or
        # filling gaps. Draw the grid into the same opaque plot image.
        strokes = None
        if Image is not None and history and right > left and bottom > top:
            size = (right-left+4, bottom-top+4)
            layer = Image.new("RGB", (2*size[0], 2*size[1]), self.palette.card)
            strokes = ImageDraw.Draw(layer)
            origin = (left-2, top-2)

        def pixel(x, y):
            return 2*(x-origin[0]), 2*(y-origin[1])

        for i in range(5):
            part = i/4
            x = left + part*(right-left)
            y = bottom - part*(bottom-top)
            if strokes is not None:
                strokes.line([pixel(left, y), pixel(right, y)], fill=self.palette.grid, width=2)
                strokes.line([pixel(x, top), pixel(x, bottom)], fill=self.palette.grid, width=2)
            else:
                c.create_line(left, y, right, y, fill=self.palette.grid)
                c.create_line(x, top, x, bottom, fill=self.palette.grid)
            self.text(left-8, y, f"{y_bounds[0] + part*(y_bounds[1]-y_bounds[0]):.4g}", 8, self.palette.muted, "e", mono=True)
            if is_xy:
                tick = fmt(x_bounds[0] + part*(x_bounds[1]-x_bounds[0]))
            else:
                dt = round(self.span*(part-1), 2)
                tick = f"{dt/1000:g}s" if self.span >= 1000 else f"{dt:g}ms"
            self.text(x, h-15, tick, 8, self.palette.muted, "center", mono=True)
        if len(self.series) == 1:
            self.text(right, 24, self.series[0][1]["unit"], 10, self.palette.muted, "e")
        else:
            for n, (_, s) in enumerate(self.series):
                x = left+(right-left)*n/len(self.series)
                color = self.color(s)
                c.create_rectangle(x, 40, x+11, 46, fill=color, outline=self.palette.grid)
                self.text(x+16, 43, f"{s['label']} ({s['unit']})" if s["unit"] else s["label"], 9, self.ink(color))
        points = []
        for row in reversed(history):
            if row["t_ms"] < start:
                break
            points.append(row)
        bins = None
        if self.kind in ("trend", "waveform") and len(points) > 2*(right-left):
            bins = plot_bins(reversed(points), start, self.span, left, right-left)
        for index, signal in (self.series[1:] if is_xy else self.series):
            color = self.color(signal)
            outline = self.palette.muted if contrast(color, self.palette.card) < 3 else ""
            line = []

            def flush():
                if len(line) >= 4:
                    if strokes is not None:
                        coords = [pixel(x, y) for x, y in zip(line[::2], line[1::2])]
                        if outline:
                            strokes.line(coords, fill=outline, width=6)
                        strokes.line(coords, fill=color, width=3)
                    else:
                        if outline:
                            c.create_line(*line, fill=outline, width=3.2)
                        c.create_line(*line, fill=color, width=1.6)
                elif len(line) == 2:
                    x, y = line
                    if strokes is not None:
                        strokes.ellipse([pixel(x-1.5, y-1.5), pixel(x+1.5, y+1.5)],
                                        fill=color, outline=outline or None)
                    else:
                        c.create_oval(x-1.5, y-1.5, x+1.5, y+1.5, fill=color, outline=outline)
                line.clear()

            if bins is not None:
                for x, value, gap in plot_envelope(bins, index):
                    if gap or value is None:
                        flush()
                    if value is not None:
                        y = bottom - fraction(value, y_bounds)*(bottom-top)
                        line.extend((x, y))
                flush()
                continue
            prior = None
            for row in reversed(points):
                value = row["values"][index]
                x_value = row["values"][self.series[0][0]] if is_xy else row["t_ms"]
                gap = sample_gap(prior, row)
                prior = row
                if gap or value is None or x_value is None:
                    flush()
                if value is None or x_value is None:
                    continue
                if self.kind == "digital":
                    value = int(value != 0)
                x = left + fraction(x_value, x_bounds)*(right-left)
                y = bottom - fraction(value, y_bounds)*(bottom-top)
                if self.kind == "digital" and line:
                    line.extend((x, line[-1]))
                line.extend((x, y))
            flush()
        if strokes is not None:
            self.waveform_image = ImageTk.PhotoImage(layer.resize(size, Image.BOX))
            c.create_image(*origin, anchor="nw", image=self.waveform_image)

    def trace(self, w, h, data):
        c = self.canvas
        spans = sorted(data.get("spans", []), key=lambda s: s["end_ms"])
        if not spans:
            self.text(16, 59, "等待带时间戳的事件", 11, self.palette.muted)
            return
        self.text(w-16, 24, data["clock_id"], 9, self.palette.muted, "e")
        if self.kind == "events":
            for i, s in enumerate(reversed(spans[-7:])):
                y = 54+22*i
                self.text(16, y, f"{s['start_ms']:,.2f} ms", 9, self.palette.muted, mono=True)
                self.text(125, y, f"{s['lane']}  ·  {s['label']}", 10)
            return
        end = spans[-1]["end_ms"]
        start = max(0, end-self.span)
        if start == end:
            end += 1
        spans = [s for s in spans if s["end_ms"] >= start]
        all_lanes = sorted({s["lane"] for s in spans})
        lanes = all_lanes[:6]
        left, right = min(130, w*0.34), w-16
        lane_height = (h-82)/len(lanes)
        for i, lane in enumerate(lanes):
            y = 51+i*lane_height
            self.text(12, y+lane_height/2, lane, 9, self.palette.muted)
            c.create_rectangle(left, y, right, y+lane_height-4, fill=self.palette.background, width=0)
            for s in spans:
                if s["lane"] != lane:
                    continue
                a = left + fraction(s["start_ms"], (start, end))*(right-left)
                b = left + fraction(s["end_ms"], (start, end))*(right-left)
                b = min(right, max(a+1, b))
                lane_color = self.palette.channels[i]
                c.create_rectangle(a, y+2, b, y+lane_height-6, fill=lane_color, width=0)
                if b-a > 76 and lane_height >= 16:
                    ink = "#17212a" if luminance(lane_color) > 0.32 else "#f5f7f8"
                    self.text(a+5, y+lane_height/2-1, s["label"][:int((b-a)/9)], 8, ink)
        extra = f" · 另有 {len(all_lanes)-6} 路" if len(all_lanes) > 6 else ""
        self.text(right, h-14, f"{fmt(start)} – {fmt(end)} ms{extra}", 9, self.palette.muted, "e", mono=True)

    def debug(self, w, snapshot):
        c = self.canvas
        if snapshot is None:
            self.text(16, 64, "等待调试快照", 11, self.palette.muted)
            return
        stop = snapshot["stop_id"]
        scope = f"停止 #{stop}" if stop is not None else "运行中"
        self.text(16, 52, f"{snapshot['core_id']}  ·  {scope}", 10, self.palette.muted)
        items = snapshot["frames"] if self.kind == "call_stack" else snapshot["exception"]
        for i, item in enumerate(items[:6]):
            y = 79+22*i
            if self.kind == "call_stack":
                self.text(16, y, item["pc"], 9, self.palette.channels[0], mono=True)
                source = item.get("file")
                suffix = f"   {os.path.basename(source)}:{item.get('line') or '?'}" if source else ""
                self.text(125, y, (item["function"] + suffix)[:max(8, int((w-135)/8))], 10)
            else:
                self.text(16, y, item["label"], 9, self.palette.muted)
                self.text(125, y, item["value"][:max(8, int((w-135)/8))], 10)
        if not items:
            self.text(16, 79, "无记录", 10, self.palette.muted)
        elif len(items) > 6:
            self.text(w-16, 52, f"另有 {len(items)-6} 项", 9, self.palette.muted, "e")


def receive(updates):
    for line in sys.stdin:
        updates.put(json.loads(line))
    updates.put(None)


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    settings = json.loads(sys.stdin.readline())
    signals = {s["id"]: (i, dict(s, index=i)) for i, s in enumerate(settings["signals"])}
    app = tk.Tk()
    app.geometry("1170x780")
    app.minsize(760, 450)
    header = tk.Frame(app, padx=18, pady=14)
    header.pack(fill="x")
    label = tk.Label(header, font=(FONT, -26, "bold"))
    label.pack(side="left")
    paused = False

    def pause(_=None):
        nonlocal paused
        paused = not paused
        pause_button.configure(text="继续" if paused else "暂停")

    def switch_theme():
        theme = "dark" if current["theme"] == "light" else "light"
        print(json.dumps({"theme": theme}), flush=True)

    pause_button = tk.Button(header, text="暂停", command=pause, relief="flat", padx=12, font=(FONT, -13))
    pause_button.pack(side="right")
    theme_button = tk.Button(header, command=switch_theme, relief="flat", padx=12, font=(FONT, -13))
    theme_button.pack(side="right", padx=(0, 8))
    status = tk.Label(header, font=(FONT, -13))
    status.pack(side="right", padx=14)
    app.bind("<space>", pause)
    app.bind("<Escape>", lambda _: app.destroy())
    rtt = tk.Text(app, height=4, wrap="word", padx=10, pady=6, state="disabled")
    surface = tk.Canvas(app, highlightthickness=0)
    scroll = tk.Scrollbar(app, orient="vertical", command=surface.yview)
    scroll.pack(side="right", fill="y")
    surface.pack(fill="both", expand=True)
    surface.configure(yscrollcommand=scroll.set)
    content = tk.Frame(surface)
    viewport = surface.create_window(0, 0, anchor="nw", window=content)
    content.bind("<Configure>", lambda _: surface.configure(scrollregion=surface.bbox("all")))
    surface.bind("<Configure>", lambda ev: surface.itemconfigure(viewport, width=ev.width))
    surface.bind_all("<MouseWheel>", lambda ev: surface.yview_scroll(-1 if ev.delta > 0 else 1, "units"))
    surface.bind_all("<Button-4>", lambda _: surface.yview_scroll(-1, "units"))
    surface.bind_all("<Button-5>", lambda _: surface.yview_scroll(1, "units"))
    widgets, current = [], None
    palette = PALETTES["light"]

    def layout(view):
        nonlocal current, palette
        if view == current:
            return False
        reuse = current is not None and view["rows"] == current["rows"]
        current = view
        palette = PALETTES[view["theme"]]
        app.title("ProbeX · " + view["title"])
        for element in (app, header, surface, content):
            element.configure(bg=palette.background)
        label.configure(text=view["title"], bg=palette.background, fg=palette.text)
        status.configure(bg=palette.background)
        rtt.configure(bg=palette.background, fg=palette.text)
        theme_button.configure(text="深色主题" if view["theme"] == "light" else "浅色主题")
        for button in (pause_button, theme_button):
            button.configure(bg=palette.control, fg=palette.text,
                             activebackground=palette.grid, activeforeground=palette.text)
        scroll.configure(bg=palette.control, troughcolor=palette.background, activebackground=palette.grid)
        if reuse:
            for group in content.winfo_children():
                group.configure(bg=palette.background)
            for widget in widgets:
                widget.set_palette(palette)
        else:
            for row in content.winfo_children():
                row.destroy()
            widgets.clear()
            for row in view["rows"]:
                group = tk.Frame(content, bg=palette.background)
                group.pack(fill="x", padx=12, pady=(0, 10))
                for idx, spec in enumerate(row):
                    group.columnconfigure(idx, weight=spec["span"], uniform="widgets")
                    widget = Widget(group, spec, signals, palette)
                    widget.canvas.grid(row=0, column=idx, sticky="nsew", padx=5)
                    widgets.append(widget)
        return True

    updates = queue.Queue(maxsize=8)
    threading.Thread(target=receive, args=(updates,), daemon=True).start()
    history = deque(maxlen=16_384)
    data = {}
    visible_rows = []
    visible_data = {}
    error = None
    last_sample_at = 0.0
    layout(settings["view"])
    last_size = None
    was_paused = False
    last_status = None

    def refresh():
        nonlocal data, error, last_sample_at, visible_rows, visible_data, last_size, was_paused, last_status
        started = time.monotonic()
        changed = False
        for _ in range(8):
            try:
                frame = updates.get_nowait()
            except queue.Empty:
                break
            if frame is None:
                app.destroy()
                return
            if frame["raise"]:
                app.deiconify()
                app.lift()
            if frame.get("rtt") is not None:
                if not rtt.winfo_manager():
                    rtt.pack(side="bottom", fill="x", padx=12, pady=8)
                rtt.configure(state="normal")
                rtt.delete("1.0", "end")
                rtt.insert("1.0", frame["rtt"])
                rtt.see("end")
                rtt.configure(state="disabled")
            error = frame["error"]
            if frame["metadata"] is not None:
                data = frame["metadata"]
                changed = True
            if frame["samples"]:
                history.extend(frame["samples"])
                last_sample_at = time.monotonic()
                changed = True
        recent = time.monotonic() - last_sample_at < 1
        state = "已暂停" if paused else "采集异常" if error else "实时采样" if recent else "等待数据"
        if not signals and (data.get("spans") or data.get("snapshot")) and not paused:
            state = "事件与快照"
        if settings["playback"] and not paused:
            state = "录制回放" if not error else "回放异常"
        relayout = data and layout(data["view"])
        size = (surface.winfo_width(), surface.winfo_height())
        current_status = (state, palette.alert if error else palette.muted)
        if current_status != last_status:
            status.configure(text=current_status[0], fg=current_status[1])
            last_status = current_status
        if relayout or last_size != size or (not paused and (changed or was_paused)):
            if not paused:
                visible_rows = list(history)
                visible_data = data
            for widget in widgets:
                widget.draw(visible_rows, visible_data)
        last_size = size
        was_paused = paused
        elapsed_ms = round((time.monotonic()-started)*1000)
        app.after(max(1, REFRESH_MS-elapsed_ms), refresh)

    app.update()
    app.lift()
    print(json.dumps({"window_id": app.winfo_id()}), flush=True)
    refresh()
    app.mainloop()


if __name__ == "__main__":
    try:
        import tkinter as tk
        main()
    except Exception as error:
        print(json.dumps({"error": str(error)}), flush=True)
