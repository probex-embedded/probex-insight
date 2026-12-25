// SPDX-License-Identifier: BSD-3-Clause
use crate::cortex_bridge::{ArmExchange, ExchangeReply, FrameRequest};

pub(crate) struct AsyncBridge(pub(crate) tokio::sync::mpsc::UnboundedSender<FrameRequest>);
impl ArmExchange for AsyncBridge {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<ExchangeReply, String> {
        let (reply, rx) = std::sync::mpsc::sync_channel(1);
        self.0
            .send(FrameRequest {
                tunnel,
                opcode,
                body: body.to_vec(),
                timeout_ms,
                reply,
            })
            .map_err(|_| "Lost RSP owner")?;
        rx.recv().map_err(|_| "Lost RSP frame")?
    }
}
