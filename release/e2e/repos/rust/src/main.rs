use axum::{Router, http::StatusCode, routing::get};

#[tokio::main]
async fn main() {
    let port = std::env::var("PORT").unwrap_or_else(|_| "3000".to_string());
    let app = Router::new()
        .route("/", get(|| async { "Hello from Rust!" }))
        .route("/tls", get(tls));
    let listener = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}")).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

/// An HTTPS request with the certificates of the server the app runs on.
async fn tls() -> Result<String, (StatusCode, String)> {
    let answer = reqwest::get("https://example.com/").await.map_err(|e| (StatusCode::BAD_GATEWAY, format!("{e:?}")))?;
    Ok(format!("{} over {:?}", answer.status().as_u16(), answer.version()))
}
