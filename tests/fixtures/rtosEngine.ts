// SPDX-License-Identifier: BSD-3-Clause
import {
  ParsedElfImage,
  RtosKernelType,
  RtosSnapshot,
  RtosSyncObject,
  RtosTaskInfo,
  RtosTimerInfo,
  StackFrame,
  SystemViewEvent,
  SystemViewLane,
  SystemViewSegment,
} from '../../src/types/debugger';

interface KernelNaming {
  version: string;
  currentSymbol: string;
  idleTask: string;
  semGiveIsr: string;
  semTake: string;
  queueSend: string;
  queueRecv: string;
  delayUntil: string;
  mutexTake: string;
  mutexGive: string;
}

const KERNEL_META: Record<RtosKernelType, KernelNaming> = {
  freertos: {
    version: 'FreeRTOS v10.5.1',
    currentSymbol: 'pxCurrentTCB',
    idleTask: 'IDLE',
    semGiveIsr: 'xSemaphoreGiveFromISR',
    semTake: 'xSemaphoreTake',
    queueSend: 'xQueueSend',
    queueRecv: 'xQueueReceive',
    delayUntil: 'vTaskDelayUntil',
    mutexTake: 'xSemaphoreTakeRecursive',
    mutexGive: 'xSemaphoreGiveRecursive',
  },
  zephyr: {
    version: 'Zephyr RTOS 3.7.0',
    currentSymbol: '_kernel.cpus[0].current',
    idleTask: 'idle 00',
    semGiveIsr: 'k_sem_give',
    semTake: 'k_sem_take',
    queueSend: 'k_msgq_put',
    queueRecv: 'k_msgq_get',
    delayUntil: 'k_sleep',
    mutexTake: 'k_mutex_lock',
    mutexGive: 'k_mutex_unlock',
  },
  'rt-thread': {
    version: 'RT-Thread 5.1.0',
    currentSymbol: 'rt_current_thread',
    idleTask: 'tidle0',
    semGiveIsr: 'rt_sem_release',
    semTake: 'rt_sem_take',
    queueSend: 'rt_mq_send',
    queueRecv: 'rt_mq_recv',
    delayUntil: 'rt_thread_mdelay',
    mutexTake: 'rt_mutex_take',
    mutexGive: 'rt_mutex_release',
  },
};

export interface RtosStepResult {
  snapshot: RtosSnapshot;
  segments: SystemViewSegment[];
  events: SystemViewEvent[];
}

export class RtosTraceEngine {
  private elf: ParsedElfImage;
  private kernel: RtosKernelType = 'freertos';
  private tickCount = 0;
  private currentTimeUs = 0;
  private segIdCounter = 1;
  private evtIdCounter = 1;

  private taskRuntimesUs: Record<string, number> = {};
  private isrRuntimeUs = 0;
  private stackPeaks: Record<string, number> = {};

  private tasks: RtosTaskInfo[] = [];
  private syncObjects: RtosSyncObject[] = [];
  private timers: RtosTimerInfo[] = [];
  private lanes: SystemViewLane[] = [];

  constructor(elf: ParsedElfImage, initialKernel: RtosKernelType = 'freertos') {
    this.elf = elf;
    this.kernel = initialKernel;
    this.initEntities();
  }

  public setKernel(kernel: RtosKernelType): RtosSnapshot {
    this.kernel = kernel;
    this.initEntities();
    return this.getSnapshot();
  }

  public reset(): RtosSnapshot {
    this.tickCount = 0;
    this.currentTimeUs = 0;
    this.isrRuntimeUs = 0;
    this.taskRuntimesUs = {};
    this.stackPeaks = {};
    this.initEntities();
    return this.getSnapshot();
  }

  private resolveFuncAddr(preferredNames: string[], fallbackOffset: number): number {
    const isArm = this.elf.header.architecture === 'ARM_CORTEX_M';
    for (const name of preferredNames) {
      const sym = this.elf.symbols.find((s) => s.name === name);
      if (sym && sym.value > 0) {
        return isArm ? (sym.value & ~1) >>> 0 : sym.value >>> 0;
      }
    }
    const base = this.elf.instructions[0]?.address ?? (isArm ? 0x08000000 : 0x20000000);
    return (base + fallbackOffset) >>> 0;
  }

  private getRamBase(): number {
    const ramSec = this.elf.sections.find((s) => s.region === 'RAM' && s.addr > 0);
    if (ramSec) return (ramSec.addr & ~0xfff) >>> 0;
    return this.elf.header.architecture === 'RISCV_RV32' ? 0x80000000 : 0x20000000;
  }

  private initEntities(): void {
    const isRiscv = this.elf.header.architecture === 'RISCV_RV32';
    const meta = KERNEL_META[this.kernel];
    const ramBase = this.getRamBase();

    const ctrlFuncName = isRiscv ? 'rv32gcb_foc_step' : 'PID_Compute';
    const auxFuncName = isRiscv ? 'bitmanip_crc_clamp' : 'main';
    const entryName = isRiscv ? '_start' : 'Reset_Handler';

    const ctrlPc = this.resolveFuncAddr([ctrlFuncName, 'main'], 0x10);
    const telemPc = this.resolveFuncAddr([auxFuncName, 'main'], 0x24);
    const shellPc = this.resolveFuncAddr(['main', entryName], 0x08);
    const idlePc = this.resolveFuncAddr([entryName, 'main'], 0x00);

    const isr1Name = isRiscv ? 'MTIMER_IRQ' : 'SysTick_IRQ';
    const isr2Name = isRiscv ? 'PWM_FOC_IRQ' : 'ADC1_DMA_IRQ';
    const ctrlTaskName = isRiscv ? 'Task_FOC_Ctrl' : 'Task_PID_Ctrl';

    this.lanes = [
      { id: 'isr_tick', name: isr1Name, shortName: isRiscv ? 'MTIMER' : 'SysTick', kind: 'isr', priority: 15, colorIdx: 3 },
      { id: 'isr_ctrl', name: isr2Name, shortName: isRiscv ? 'FOC_IRQ' : 'ADC_IRQ', kind: 'isr', priority: 14, colorIdx: 1 },
      { id: 'task_ctrl', name: ctrlTaskName, shortName: isRiscv ? 'FOC_Ctrl' : 'PID_Ctrl', kind: 'task', priority: 5, colorIdx: 0 },
      { id: 'task_telem', name: 'Task_Telemetry', shortName: 'Telemetry', kind: 'task', priority: 3, colorIdx: 2 },
      { id: 'task_shell', name: 'Task_RTT_Shell', shortName: 'RTT_Shell', kind: 'task', priority: 2, colorIdx: 4 },
      { id: 'task_idle', name: meta.idleTask, shortName: meta.idleTask, kind: 'idle', priority: 0, colorIdx: 5 },
    ];

    const makeStackFrames = (
      topFunc: string,
      topPc: number,
      sp: number,
      srcFile: string,
      srcLine: number,
      args?: string
    ): StackFrame[] => [
      {
        level: 0,
        functionName: topFunc,
        address: topPc,
        sp,
        sourceFile: srcFile,
        sourceLine: srcLine,
        argsSummary: args,
      },
      {
        level: 1,
        functionName: this.kernel === 'freertos' ? 'pxPortInitialiseStack' : this.kernel === 'zephyr' ? 'z_thread_entry' : '_rt_thread_entry',
        address: shellPc,
        sp: (sp + 32) >>> 0,
        sourceFile: 'main.c',
        sourceLine: 12,
      },
    ];

    this.tasks = [
      {
        id: 'task_ctrl',
        name: ctrlTaskName,
        tcbAddr: (ramBase + 0x1200) >>> 0,
        state: 'Running',
        priority: 5,
        basePriority: 5,
        stackBase: (ramBase + 0x4000) >>> 0,
        stackSize: 1024,
        stackUsed: this.stackPeaks.task_ctrl ?? 584,
        stackHighWater: this.stackPeaks.task_ctrl ?? 628,
        cpuPercent: 28.4,
        runtimeUs: this.taskRuntimesUs.task_ctrl ?? 0,
        pc: ctrlPc,
        sp: (ramBase + 0x4000 + 1024 - 584) >>> 0,
        stackFrames: makeStackFrames(
          ctrlFuncName,
          ctrlPc,
          (ramBase + 0x4000 + 1024 - 584) >>> 0,
          isRiscv ? 'foc_rv32gcb.c' : 'pid_ctrl.c',
          isRiscv ? 18 : 14,
          isRiscv ? 'iq_ref=1.45f, dt=0.001f' : 'sp=1800.0, kp=1.35'
        ),
      },
      {
        id: 'task_telem',
        name: 'Task_Telemetry',
        tcbAddr: (ramBase + 0x1340) >>> 0,
        state: 'Blocked',
        priority: 3,
        basePriority: 3,
        stackBase: (ramBase + 0x4800) >>> 0,
        stackSize: 1024,
        stackUsed: this.stackPeaks.task_telem ?? 792,
        stackHighWater: this.stackPeaks.task_telem ?? 836,
        cpuPercent: 11.2,
        runtimeUs: this.taskRuntimesUs.task_telem ?? 0,
        pc: telemPc,
        sp: (ramBase + 0x4800 + 1024 - 792) >>> 0,
        blockReason: `${meta.queueRecv}(qTelemetry)`,
        stackFrames: makeStackFrames(
          auxFuncName,
          telemPc,
          (ramBase + 0x4800 + 1024 - 792) >>> 0,
          isRiscv ? 'foc_rv32gcb.c' : 'main.c',
          24,
          'pkt_len=32, crc=0x4a1f'
        ),
      },
      {
        id: 'task_shell',
        name: 'Task_RTT_Shell',
        tcbAddr: (ramBase + 0x1480) >>> 0,
        state: 'Ready',
        priority: 2,
        basePriority: 2,
        stackBase: (ramBase + 0x5000) >>> 0,
        stackSize: 768,
        stackUsed: this.stackPeaks.task_shell ?? 312,
        stackHighWater: this.stackPeaks.task_shell ?? 348,
        cpuPercent: 3.1,
        runtimeUs: this.taskRuntimesUs.task_shell ?? 0,
        pc: shellPc,
        sp: (ramBase + 0x5000 + 768 - 312) >>> 0,
        blockReason: `${meta.delayUntil}(5ms)`,
        stackFrames: makeStackFrames(
          'main',
          shellPc,
          (ramBase + 0x5000 + 768 - 312) >>> 0,
          'main.c',
          16,
          'rtt_ch=0'
        ),
      },
      {
        id: 'task_idle',
        name: meta.idleTask,
        tcbAddr: (ramBase + 0x15c0) >>> 0,
        state: 'Ready',
        priority: 0,
        basePriority: 0,
        stackBase: (ramBase + 0x5600) >>> 0,
        stackSize: 512,
        stackUsed: 128,
        stackHighWater: 152,
        cpuPercent: 51.0,
        runtimeUs: this.taskRuntimesUs.task_idle ?? 0,
        pc: idlePc,
        sp: (ramBase + 0x5600 + 512 - 128) >>> 0,
        stackFrames: makeStackFrames(
          meta.idleTask,
          idlePc,
          (ramBase + 0x5600 + 512 - 128) >>> 0,
          'tasks.c',
          3812
        ),
      },
    ];

    this.syncObjects = [
      {
        id: 'sem_ctrl',
        name: isRiscv ? 'semFocSync' : 'semAdcReady',
        kind: 'Semaphore',
        address: (ramBase + 0x1800) >>> 0,
        count: 0,
        maxCount: 1,
        waitingTasks: [ctrlTaskName],
      },
      {
        id: 'q_telem',
        name: 'qTelemetry',
        kind: 'Queue',
        address: (ramBase + 0x1880) >>> 0,
        count: 2,
        maxCount: 16,
        waitingTasks: ['Task_Telemetry'],
      },
      {
        id: 'mtx_rtt',
        name: 'mtxRttTx',
        kind: 'Mutex',
        address: (ramBase + 0x1920) >>> 0,
        count: 1,
        maxCount: 1,
        ownerTask: undefined,
        waitingTasks: [],
      },
      {
        id: 'evt_fault',
        name: 'egSysFaults',
        kind: 'EventGroup',
        address: (ramBase + 0x1980) >>> 0,
        count: 0x0003,
        maxCount: 0xffff,
        waitingTasks: [],
      },
    ];

    this.timers = [
      {
        id: 'tmr_wdg',
        name: 'tmrWatchdogKick',
        periodMs: 50,
        remainingMs: 32,
        autoReload: true,
        active: true,
        callbackName: 'prvWdgRefreshCb',
      },
      {
        id: 'tmr_stat',
        name: 'tmrTelemetryFlush',
        periodMs: 10,
        remainingMs: 4,
        autoReload: true,
        active: true,
        callbackName: 'prvTelemFlushCb',
      },
    ];
  }

  public advanceTick(currentPc: number, isRunTick: boolean): RtosStepResult {
    const meta = KERNEL_META[this.kernel];
    const isRiscv = this.elf.header.architecture === 'RISCV_RV32';
    const isr1Name = isRiscv ? 'MTIMER_IRQ' : 'SysTick_IRQ';
    const isr2Name = isRiscv ? 'PWM_FOC_IRQ' : 'ADC1_DMA_IRQ';
    const ctrlTaskName = isRiscv ? 'Task_FOC_Ctrl' : 'Task_PID_Ctrl';

    const frameDurationUs = isRunTick ? 1000 : 120;
    const t0 = this.currentTimeUs;
    this.tickCount += 1;
    const tick = this.tickCount;

    const segments: SystemViewSegment[] = [];
    const events: SystemViewEvent[] = [];

    const pushSeg = (laneId: string, startUs: number, endUs: number, label: string, preempted?: boolean) => {
      if (endUs <= startUs) return;
      segments.push({
        id: this.segIdCounter++,
        laneId,
        startUs,
        endUs,
        label,
        preempted,
      });
    };

    const pushEvt = (
      timestampUs: number,
      laneId: string,
      contextName: string,
      type: SystemViewEvent['type'],
      apiName: string,
      detail: string
    ) => {
      events.push({
        id: this.evtIdCounter++,
        timestampUs,
        laneId,
        contextName,
        type,
        apiName,
        detail,
      });
    };

    // Deterministic micro-jitter based on tick index
    const jitter = ((tick * 37) % 45) - 20;
    let cursor = t0;

    if (isRunTick) {
      // 1. SysTick / MTIMER ISR at start of 1ms frame
      const sysTickDur = 22 + ((tick * 7) % 10);
      pushEvt(cursor, 'isr_tick', isr1Name, 'ISR_ENTER', isr1Name, `Tick #${tick}`);
      pushSeg('isr_tick', cursor, cursor + sysTickDur, isr1Name);
      cursor += sysTickDur;
      this.isrRuntimeUs += sysTickDur;
      pushEvt(cursor, 'isr_tick', isr1Name, 'ISR_EXIT', 'ISR_Exit', `dur=${sysTickDur}µs`);

      // 2. ADC / FOC Hardware IRQ wakes high-priority Control Task
      const adcDur = 48 + ((tick * 13) % 24);
      pushEvt(cursor, 'isr_ctrl', isr2Name, 'ISR_ENTER', isr2Name, isRiscv ? 'SVPWM ZRO' : 'ADC EOC');
      pushSeg('isr_ctrl', cursor, cursor + adcDur, isr2Name);
      pushEvt(
        cursor + Math.floor(adcDur * 0.6),
        'isr_ctrl',
        isr2Name,
        'SYNC',
        meta.semGiveIsr,
        `→ ${ctrlTaskName}`
      );
      cursor += adcDur;
      this.isrRuntimeUs += adcDur;
      pushEvt(cursor, 'isr_ctrl', isr2Name, 'ISR_EXIT', 'ISR_Exit', `dur=${adcDur}µs`);

      // 3. Control Task executes (occasionally preempted mid-way by a fast ADC/PWM IRQ!)
      const ctrlDurTotal = Math.max(180, 265 + jitter);
      const hasMidPreempt = tick % 3 === 0;
      if (hasMidPreempt) {
        const part1 = Math.floor(ctrlDurTotal * 0.48);
        const midIrqDur = 36 + ((tick * 5) % 14);
        const part2 = ctrlDurTotal - part1;

        pushEvt(cursor, 'task_ctrl', ctrlTaskName, 'TASK_START', 'CtxSwitch', 'Resumed (Prio 5)');
        pushSeg('task_ctrl', cursor, cursor + part1, ctrlTaskName, true);
        cursor += part1;

        pushEvt(cursor, 'isr_ctrl', isr2Name, 'ISR_ENTER', isr2Name, 'Preempted Control');
        pushSeg('isr_ctrl', cursor, cursor + midIrqDur, `${isr2Name} (Preempt)`);
        cursor += midIrqDur;
        this.isrRuntimeUs += midIrqDur;
        pushEvt(cursor, 'isr_ctrl', isr2Name, 'ISR_EXIT', 'ISR_Exit', `dur=${midIrqDur}µs`);

        pushSeg('task_ctrl', cursor, cursor + part2, ctrlTaskName);
        cursor += part2;
      } else {
        pushEvt(cursor, 'task_ctrl', ctrlTaskName, 'TASK_START', 'CtxSwitch', 'Resumed (Prio 5)');
        pushSeg('task_ctrl', cursor, cursor + ctrlDurTotal, ctrlTaskName);
        cursor += ctrlDurTotal;
      }
      this.taskRuntimesUs.task_ctrl = (this.taskRuntimesUs.task_ctrl ?? 0) + ctrlDurTotal;
      pushEvt(cursor, 'task_ctrl', ctrlTaskName, 'SYNC', meta.queueSend, 'qTelemetry (+1 frame)');
      pushEvt(cursor, 'task_ctrl', ctrlTaskName, 'TASK_STOP', meta.semTake, 'Waiting next IRQ');

      // 4. Telemetry task runs every 2nd tick
      const runTelem = tick % 2 === 0;
      if (runTelem) {
        const telemDur = 145 + ((tick * 19) % 75);
        pushEvt(cursor, 'task_telem', 'Task_Telemetry', 'TASK_START', 'CtxSwitch', 'qTelemetry ready');
        pushSeg('task_telem', cursor, cursor + telemDur, 'Task_Telemetry');
        cursor += telemDur;
        this.taskRuntimesUs.task_telem = (this.taskRuntimesUs.task_telem ?? 0) + telemDur;
        pushEvt(cursor, 'task_telem', 'Task_Telemetry', 'SYNC', meta.mutexTake, 'mtxRttTx → RTT0');
        pushEvt(cursor, 'task_telem', 'Task_Telemetry', 'TASK_STOP', meta.queueRecv, 'Blocked on qTelemetry');
      }

      // 5. RTT Shell runs every 4th tick
      const runShell = tick % 4 === 1;
      if (runShell) {
        const shellDur = 75 + ((tick * 11) % 40);
        pushEvt(cursor, 'task_shell', 'Task_RTT_Shell', 'TASK_START', 'CtxSwitch', 'Poll RTT down-buf');
        pushSeg('task_shell', cursor, cursor + shellDur, 'Task_RTT_Shell');
        cursor += shellDur;
        this.taskRuntimesUs.task_shell = (this.taskRuntimesUs.task_shell ?? 0) + shellDur;
        pushEvt(cursor, 'task_shell', 'Task_RTT_Shell', 'TASK_STOP', meta.delayUntil, 'Sleep 4ms');
      }

      // 6. Remainder of 1ms frame is IDLE
      const frameEnd = t0 + frameDurationUs;
      if (cursor < frameEnd) {
        const idleDur = frameEnd - cursor;
        pushSeg('task_idle', cursor, frameEnd, meta.idleTask);
        this.taskRuntimesUs.task_idle = (this.taskRuntimesUs.task_idle ?? 0) + idleDur;
      }
      this.currentTimeUs = frameEnd;
    } else {
      // Single-step mode: advance control task micro-slice cleanly
      pushSeg('task_ctrl', cursor, cursor + frameDurationUs, `${ctrlTaskName} (Step)`);
      this.taskRuntimesUs.task_ctrl = (this.taskRuntimesUs.task_ctrl ?? 0) + frameDurationUs;
      pushEvt(cursor, 'task_ctrl', ctrlTaskName, 'USER', 'Step', `PC=0x${(currentPc >>> 0).toString(16)}`);
      this.currentTimeUs = t0 + frameDurationUs;
    }

    // Update live Task TCB metrics (stack usage, high-water mark, states, CPU%)
    const totalUs = Math.max(1, this.currentTimeUs);
    const activeId = tick % 4 === 0 ? 'task_telem' : tick % 7 === 0 ? 'task_shell' : 'task_ctrl';

    this.tasks = this.tasks.map((t) => {
      const rt = this.taskRuntimesUs[t.id] ?? 0;
      const wave = Math.round(Math.sin(tick * 0.45 + t.priority) * 28);
      const nextUsed = Math.max(
        96,
        Math.min(t.stackSize - 32, t.stackUsed + Math.round(wave * 0.25))
      );
      const nextHighWater = Math.max(t.stackHighWater, nextUsed);
      this.stackPeaks[t.id] = nextHighWater;

      const isActive = t.id === activeId;
      const nextState =
        isActive
          ? 'Running'
          : t.id === 'task_idle'
          ? 'Ready'
          : t.id === 'task_ctrl'
          ? 'Ready'
          : 'Blocked';

      return {
        ...t,
        state: nextState,
        pc: isActive ? currentPc >>> 0 : t.pc,
        stackUsed: nextUsed,
        stackHighWater: nextHighWater,
        sp: (t.stackBase + t.stackSize - nextUsed) >>> 0,
        runtimeUs: rt,
        cpuPercent: Number(((rt / totalUs) * 100).toFixed(1)),
        stackFrames: isActive && t.stackFrames.length
          ? [
              {
                ...t.stackFrames[0]!,
                address: currentPc >>> 0,
                sp: (t.stackBase + t.stackSize - nextUsed) >>> 0,
              },
              ...t.stackFrames.slice(1),
            ]
          : t.stackFrames,
      };
    });

    // Update sync objects & timers
    this.syncObjects = this.syncObjects.map((obj) => {
      if (obj.id === 'q_telem') {
        const nextCount = (tick % 5) + 1;
        return {
          ...obj,
          count: nextCount,
          waitingTasks: nextCount === 0 ? ['Task_Telemetry'] : [],
        };
      }
      if (obj.id === 'mtx_rtt') {
        return {
          ...obj,
          count: tick % 2 === 0 ? 0 : 1,
          ownerTask: tick % 2 === 0 ? 'Task_Telemetry' : undefined,
          waitingTasks: tick % 4 === 0 ? ['Task_RTT_Shell'] : [],
        };
      }
      if (obj.id === 'sem_ctrl') {
        return {
          ...obj,
          count: activeId === 'task_ctrl' ? 0 : 1,
          waitingTasks: activeId === 'task_ctrl' ? [] : [ctrlTaskName],
        };
      }
      return obj;
    });

    this.timers = this.timers.map((tmr) => {
      const rem = tmr.remainingMs - 1;
      return {
        ...tmr,
        remainingMs: rem <= 0 ? tmr.periodMs : rem,
      };
    });

    return {
      snapshot: this.getSnapshot(),
      segments,
      events,
    };
  }

  public getSnapshot(): RtosSnapshot {
    const meta = KERNEL_META[this.kernel];
    const totalUs = Math.max(1, this.currentTimeUs);
    const idleUs = this.taskRuntimesUs.task_idle ?? 0;
    const isrPct = Number(((this.isrRuntimeUs / totalUs) * 100).toFixed(1));
    const idlePct = Number(((idleUs / totalUs) * 100).toFixed(1));
    const taskPct = Number(Math.max(0, 100 - isrPct - idlePct).toFixed(1));

    const runningTask = this.tasks.find((t) => t.state === 'Running') ?? this.tasks[0];
    const stackTotal = this.tasks.reduce((sum, t) => sum + t.stackSize, 0);

    return {
      kernel: this.kernel,
      kernelVersion: meta.version,
      kernelSymbol: meta.currentSymbol,
      tickCount: this.tickCount,
      tickRateHz: 1000,
      activeTaskId: runningTask?.id ?? 'task_ctrl',
      heapUsed: stackTotal + 1664,
      heapTotal: 16384,
      tasks: this.tasks.map((t) => ({
        ...t,
        stackFrames: t.stackFrames.map((f) => ({ ...f })),
      })),
      syncObjects: this.syncObjects.map((o) => ({
        ...o,
        waitingTasks: [...o.waitingTasks],
      })),
      timers: this.timers.map((tmr) => ({ ...tmr })),
      lanes: this.lanes.map((l) => ({ ...l })),
      cpuLoad: {
        isrPercent: isrPct,
        taskPercent: taskPct,
        idlePercent: idlePct,
      },
    };
  }
}
