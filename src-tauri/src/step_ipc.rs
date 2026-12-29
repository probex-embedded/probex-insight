// SPDX-License-Identifier: BSD-3-Clause
//! Opt in to Tauri's message responder for stops and selected WebView2 transfers.
//! Leave the default invoke system intact for all other calls.
#[derive(Default)]
pub struct StepIpc(Option<String>);

impl<R: tauri::Runtime> tauri::plugin::Plugin<R> for StepIpc {
    fn name(&self) -> &'static str {
        "step-ipc"
    }

    fn initialize(
        &mut self,
        app: &tauri::AppHandle<R>,
        _: serde_json::Value,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let key = serde_json::to_string(app.invoke_key())?;
        self.0 = Some(include_str!("step_ipc.js").replace("__STEP_KEY__", &key));
        Ok(())
    }

    fn initialization_script(&self) -> Option<String> {
        self.0.clone()
    }
}

#[cfg(windows)]
mod receipts;

/// Keep one command table for both the standard and WebView2 responders.
pub fn handler<F>(commands: F) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync
where
    F: Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        #[cfg(windows)]
        if let Some(receipt) = receipts::Receipt::for_message(&invoke.message) {
            receipt.dispatch(invoke);
            return true;
        }
        commands(invoke)
    }
}
