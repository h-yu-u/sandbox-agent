package main

import (
	"net/http"

	"github.com/h-yu-u/sandbox-agent/internal/web"
)

// webHandler serves the web workbench at "/".
func webHandler() http.Handler { return web.Handler() }
