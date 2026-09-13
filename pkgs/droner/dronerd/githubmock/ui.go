package githubmock

import (
	"embed"
	"net/http"
)

//go:embed ui/*
var assets embed.FS

func (s *Server) serveUI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	name := r.URL.Path
	if name == "/" {
		name = "/index.html"
	}
	switch name {
	case "/index.html", "/app.js", "/style.css":
		http.ServeFileFS(w, r, assets, "ui"+name)
	default:
		http.NotFound(w, r)
	}
}
