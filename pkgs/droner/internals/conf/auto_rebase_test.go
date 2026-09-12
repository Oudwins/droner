package conf

import (
	"testing"
)

func TestAutoRebaseConfig(t *testing.T) {
	var defaults Config
	if err := ConfigSchema.Parse(map[string]any{}, &defaults); err != nil {
		t.Fatal(err)
	}
	c := defaults.Sessions.AutoRebase
	if !c.Enabled || !c.ResolveConflicts || c.Push || c.IncludeDrafts || c.Remote != "origin" || c.BaseBranch != "main" || c.TimeoutSeconds != 120 || c.AgentName != "build" || c.Prompt != DefaultRebasePrompt {
		t.Fatalf("unexpected defaults: %+v", c)
	}
	var parsed Config
	payload := map[string]any{"sessions": map[string]any{"autoRebase": map[string]any{
		"enabled": false, "remote": "upstream", "baseBranch": "", "includeDrafts": true,
		"resolveConflicts": false, "push": true, "timeoutSeconds": 30,
		"model": "provider/resolver", "agentName": "resolver", "prompt": "Resolve {branch}",
	}}}
	if err := ConfigSchema.Parse(payload, &parsed); err != nil {
		t.Fatal(err)
	}
	want := AutoRebaseConfig{Remote: "upstream", IncludeDrafts: true, Push: true, TimeoutSeconds: 30, Model: "provider/resolver", AgentName: "resolver", Prompt: "Resolve {branch}"}
	if parsed.Sessions.AutoRebase != want {
		t.Fatalf("config = %+v, want %+v", parsed.Sessions.AutoRebase, want)
	}
	for _, invalid := range []map[string]any{{"timeoutSeconds": 0}, {"timeoutSeconds": -1}, {"remote": " "}, {"prompt": " "}} {
		if err := ConfigSchema.Parse(map[string]any{"sessions": map[string]any{"autoRebase": invalid}}, &parsed); err == nil {
			t.Fatalf("accepted invalid config: %+v", invalid)
		}
	}
}
