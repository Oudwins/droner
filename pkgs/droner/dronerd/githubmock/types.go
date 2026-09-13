// Package githubmock provides a memory-only GitHub REST simulator and control UI.
// It has no dependency on Droner's runtime, event stores, or debugger.
package githubmock

import (
	"encoding/json"
	"time"
)

// Repository stores GitHub-shaped documents once, indexed by their route identity.
type Repository struct {
	Owner    string                     `json:"owner"`
	Name     string                     `json:"name"`
	Branches map[string]bool            `json:"branches"`
	Pulls    map[string]json.RawMessage `json:"pulls"`
	Reviews  map[string]json.RawMessage `json:"reviews"`
	Commits  map[string]Commit          `json:"commits"`
}

type Commit struct {
	Status json.RawMessage `json:"status"`
	Checks json.RawMessage `json:"checks"`
}

type Target struct {
	Owner        string    `json:"owner"`
	Repo         string    `json:"repo"`
	Branch       string    `json:"branch"`
	FirstSeen    time.Time `json:"firstSeen"`
	LastSeen     time.Time `json:"lastSeen"`
	RequestCount int       `json:"requestCount"`
}

// Faults match decoded GitHub paths (without the /api mount prefix).
// Remaining=nil means persistent; zero means exhausted. First matching rule wins.
type Fault struct {
	ID         string            `json:"id"`
	Method     string            `json:"method,omitempty"`
	Path       string            `json:"path,omitempty"`
	Query      map[string]string `json:"query,omitempty"`
	Status     int               `json:"status,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	Body       *string           `json:"body,omitempty"`
	DelayMS    int               `json:"delayMs,omitempty"`
	Disconnect bool              `json:"disconnect,omitempty"`
	Remaining  *int              `json:"remaining"`
}

type Request struct {
	At         time.Time         `json:"at"`
	Method     string            `json:"method"`
	Path       string            `json:"path"`
	Status     int               `json:"status"`
	Headers    map[string]string `json:"headers"`
	Body       string            `json:"body"`
	Truncated  bool              `json:"truncated"`
	DurationMS int64             `json:"durationMs"`
	FaultID    string            `json:"faultId,omitempty"`
	Outcome    string            `json:"outcome"`
}
