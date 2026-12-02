use std::net::SocketAddr;

use axum::Router;
use axum::extract::{ConnectInfo, Request};
use axum::http::Extensions;
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder;
use tokio::net::{TcpListener, TcpStream};
use tower::Service;
use tracing::{debug, info};

/// Serves plain HTTP: `health`, `identify` and `/link` (ADR-0044). Access
/// Clients seal everything they send, so the server needs no TLS.
pub async fn serve(listener: TcpListener, app: Router) -> Result<(), std::io::Error> {
    let addr = listener.local_addr()?;
    info!(%addr, "http listening");

    loop {
        let (stream, peer) = listener.accept().await?;
        let local = stream.local_addr()?;
        let app = app.clone();
        tokio::spawn(async move {
            if let Err(error) = serve_http(stream, Peers { peer, local }, app).await {
                debug!(%peer, %error, "connection closed with error");
            }
        });
    }
}

/// Both ends of a connection: the client's address, and the one of Core's
/// that it reached.
#[derive(Debug, Clone, Copy)]
pub struct Peers {
    pub peer: SocketAddr,
    pub local: SocketAddr,
}

impl Peers {
    fn insert_into(self, extensions: &mut Extensions) {
        extensions.insert(ConnectInfo(self.peer));
        extensions.insert(self);
    }
}

async fn serve_http(
    stream: TcpStream,
    peers: Peers,
    app: Router,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let io = TokioIo::new(stream);
    let service = hyper::service::service_fn(move |mut req: Request<Incoming>| {
        peers.insert_into(req.extensions_mut());
        let mut app = app.clone();
        async move { app.call(req).await }
    });

    Builder::new(TokioExecutor::new())
        .serve_connection_with_upgrades(io, service)
        .await?;
    Ok(())
}
