package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/radeniance/piti-pecut/backend/internal/db"
)

type wsClient struct {
	conn *websocket.Conn
	role string // "pwa" | "agent"
	send chan []byte
}

// Hub broadcasts real-time Brain events to connected PWA dashboards and the Windows Laptop Agent.
type Hub struct {
	mu       sync.RWMutex
	clients  map[*wsClient]struct{}
	store    db.Store
	upgrader websocket.Upgrader
	logger   *slog.Logger
}

func NewHub(store db.Store, logger *slog.Logger) *Hub {
	return &Hub{
		clients: make(map[*wsClient]struct{}),
		store:   store,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		},
		logger: logger,
	}
}

func (h *Hub) BroadcastEvent(eventType string, payload any) {
	msg, err := json.Marshal(map[string]any{
		"type":      eventType,
		"payload":   payload,
		"timestamp": time.Now().UTC().Format(time.RFC3339),
	})
	if err != nil {
		return
	}

	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		select {
		case c.send <- msg:
		default:
			// Drop slow client message rather than blocking the escalation loop.
		}
	}
}

func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}

	role := r.URL.Query().Get("role")
	if role != "agent" {
		role = "pwa"
	}

	client := &wsClient{
		conn: conn,
		role: role,
		send: make(chan []byte, 32),
	}

	h.register(client)
	defer h.unregister(client)

	// Writer goroutine
	go func() {
		defer conn.Close()
		for msg := range client.send {
			_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		}
	}()

	// Reader loop (handles ping/pong and client disconnect cleanly)
	for {
		if _, _, err := conn.ReadMessage(); err != nil {
			return
		}
	}
}

func (h *Hub) register(c *wsClient) {
	h.mu.Lock()
	h.clients[c] = struct{}{}
	agentCount := h.countRoleLocked("agent")
	h.mu.Unlock()

	h.logger.Info("ws client connected", "role", c.role)
	if c.role == "agent" && agentCount == 1 {
		settings, err := h.store.SetLaptopOnline(context.Background(), true)
		if err == nil {
			h.BroadcastEvent("settings_updated", settings)
		}
	}
}

func (h *Hub) unregister(c *wsClient) {
	h.mu.Lock()
	delete(h.clients, c)
	close(c.send)
	agentCount := h.countRoleLocked("agent")
	h.mu.Unlock()

	h.logger.Info("ws client disconnected", "role", c.role)
	if c.role == "agent" && agentCount == 0 {
		settings, err := h.store.SetLaptopOnline(context.Background(), false)
		if err == nil {
			h.BroadcastEvent("settings_updated", settings)
		}
	}
}

func (h *Hub) countRoleLocked(role string) int {
	n := 0
	for c := range h.clients {
		if c.role == role {
			n++
		}
	}
	return n
}

// HasOnlineAgent reports whether at least one Desktop Overlay / Laptop Agent is currently connected via WS.
func (h *Hub) HasOnlineAgent() bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.countRoleLocked("agent") > 0
}
