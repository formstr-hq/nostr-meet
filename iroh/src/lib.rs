// A small browser wrapper around iroh: one QUIC stream per media frame.
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayUrl, endpoint::{Connection, presets}};
use wasm_bindgen::prelude::*;

const ALPN: &[u8] = b"nostr-meet/media/0";

fn js(e: impl std::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}

#[wasm_bindgen]
pub struct Node(Endpoint);

#[wasm_bindgen]
impl Node {
    pub async fn spawn() -> Result<Node, JsError> {
        let endpoint = Endpoint::builder(presets::N0).alpns(vec![ALPN.to_vec()]).bind().await.map_err(js)?;
        endpoint.online().await;
        Ok(Node(endpoint))
    }

    /// "<endpoint id> <relay url>", enough for another browser to dial us.
    pub fn addr(&self) -> String {
        let addr = self.0.addr();
        let relay = addr.relay_urls().next().map(|u| u.to_string()).unwrap_or_default();
        format!("{} {}", addr.id, relay)
    }

    pub async fn connect(&self, addr: String) -> Result<Link, JsError> {
        let (id, relay) = addr.split_once(' ').ok_or_else(|| JsError::new("bad address"))?;
        let id: EndpointId = id.parse().map_err(js)?;
        let relay: RelayUrl = relay.parse().map_err(js)?;
        let conn = self.0.connect(EndpointAddr::new(id).with_relay_url(relay), ALPN).await.map_err(js)?;
        Ok(Link(conn))
    }

    pub async fn accept(&self) -> Result<Link, JsError> {
        let incoming = self.0.accept().await.ok_or_else(|| JsError::new("closed"))?;
        Ok(Link(incoming.await.map_err(js)?))
    }
}

#[wasm_bindgen]
pub struct Link(Connection);

#[wasm_bindgen]
impl Link {
    /// The endpoint id at the other end.
    pub fn remote(&self) -> String {
        self.0.remote_id().to_string()
    }

    /// With `wait`, resolves only once the other side has the data, which the
    /// caller uses to avoid queueing video faster than the relay carries it.
    pub async fn send(&self, data: Vec<u8>, wait: bool) -> Result<(), JsError> {
        let mut stream = self.0.open_uni().await.map_err(js)?;
        stream.write_all(&data).await.map_err(js)?;
        stream.finish().map_err(js)?;
        if wait {
            stream.stopped().await.map_err(js)?;
        }
        Ok(())
    }

    pub async fn recv(&self) -> Result<Vec<u8>, JsError> {
        let mut stream = self.0.accept_uni().await.map_err(js)?;
        stream.read_to_end(4 << 20).await.map_err(js)
    }

    pub fn close(&self) {
        self.0.close(0u32.into(), b"bye");
    }
}
