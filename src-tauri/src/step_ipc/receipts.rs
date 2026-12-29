// SPDX-License-Identifier: BSD-3-Clause
//! WebView2 can deliver a small JSON reply as data. Tauri's default message
//! responder evaluates a new callback script on the renderer for each reply.
//! Only the main workbench opts in, and only for bounded memory transactions.
use tauri::{
    ipc::{CallbackFn, Invoke, InvokeBody, InvokeMessage, InvokeResponse, InvokeResponseBody},
    Manager, Url, Wry,
};
use uuid::Uuid;

const HEADER: &str = "x-probex-receipt";

fn bundled(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str() == Some("tauri.localhost")
        && url.port().is_none()
}

fn small_request(body: &serde_json::Value) -> bool {
    // Match the byte limit in ProbeXTauriUsbTransport.tryMemoryMessage.
    match body["action"].as_str() {
        Some("read_memory") => body["length"].as_u64().is_some_and(|size| size <= 1024),
        Some("write_memory") => body["data"]
            .as_array()
            .is_some_and(|data| data.len() <= 1024),
        Some("halted_status") => true,
        _ => false,
    }
}

pub(super) struct Receipt {
    id: Uuid,
    url: Url,
}

impl Receipt {
    pub(super) fn for_message(message: &InvokeMessage<Wry>) -> Option<Self> {
        let ticket = message.headers().get(HEADER)?.to_str().ok()?;
        let id = Uuid::try_parse(ticket).ok()?;
        let InvokeBody::Json(body) = message.payload() else {
            return None;
        };
        if message.command() != "cortex_debug_arm"
            || message.webview_ref().label() != "main"
            || !small_request(body)
        {
            return None;
        }
        let url = message.webview_ref().url().ok()?;
        bundled(&url).then_some(Self { id, url })
    }

    pub(super) fn dispatch(self, invoke: Invoke<Wry>) {
        // The outer invoke has passed Tauri's key and ACL checks. Install a
        // custom responder through on_message, retaining the same command,
        // payload, window and ACL. Removing the opt-in header makes the inner
        // dispatch go straight to the generated handler, exactly once.
        let Invoke {
            message, resolver, ..
        } = invoke;
        let view = message.webview();
        let mut headers = message.headers().clone();
        headers.remove(HEADER);
        let request = tauri::webview::InvokeRequest {
            cmd: message.command().to_owned(),
            url: self.url.clone(),
            body: message.payload().clone(),
            headers,
            invoke_key: view.app_handle().invoke_key().to_owned(),
            // This responder owns delivery and never runs these callback IDs.
            callback: CallbackFn(0),
            error: CallbackFn(0),
        };
        view.on_message(
            request,
            Box::new(move |view, _, response, _, _| {
                let json = match response {
                    InvokeResponse::Ok(InvokeResponseBody::Json(text)) => text,
                    InvokeResponse::Ok(body) => return resolver.resolve(body),
                    InvokeResponse::Err(error) => return resolver.invoke_error(error),
                };
                // Only a parsed UUID and Tauri's already serialized JSON are embedded.
                let packet = format!(r#"{{"probeReceipt":"{}","value":{json}}}"#, self.id);
                let original = resolver.clone();
                let target = view.clone();
                let queued = view.with_webview(move |platform| {
                    if target.url().ok().as_ref() != Some(&self.url) {
                        original.reject("Workbench navigated during memory access");
                        return;
                    }
                    // SAFETY: with_webview runs on the controller's UI thread.
                    // The UTF-16 string lives through the synchronous COM call.
                    let posted = unsafe {
                        platform.controller().CoreWebView2().and_then(|core| {
                            core.PostWebMessageAsJson(&windows_core::HSTRING::from(packet.as_str()))
                        })
                    };
                    if posted.is_err() {
                        // Return the completed result using the original callback.
                        // Re-executing a write after a delivery failure is unsafe.
                        original.resolve(InvokeResponseBody::Json(json));
                    }
                });
                if queued.is_err() {
                    resolver.reject("Workbench closed during memory access");
                }
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_bundled_origins_and_bounded_observations_use_web_messages() {
        assert!(bundled(&Url::parse("http://tauri.localhost/").unwrap()));
        for url in [
            "https://tauri.localhost.example/",
            "http://tauri.localhost:8080/",
            "file:///main",
        ] {
            assert!(!bundled(&Url::parse(url).unwrap()));
        }
        assert!(small_request(&json!({"action":"halted_status"})));
        assert!(small_request(
            &json!({"action":"read_memory", "length":1024})
        ));
        assert!(small_request(
            &json!({"action":"write_memory", "data":[1,2,3,4]})
        ));
        assert!(!small_request(
            &json!({"action":"write_memory", "data":vec![0;1025]})
        ));
        assert!(!small_request(
            &json!({"action":"read_memory", "length":1025})
        ));
        assert!(!small_request(&json!({"action":"read_memory"})));
        assert!(!small_request(&json!({"action":"resume"})));
    }
}
