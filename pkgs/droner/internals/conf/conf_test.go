package conf

import (
	"encoding/json"
	"testing"
)

func TestConfigSchemaParsesDefaultModel(t *testing.T) {
	var payload map[string]any
	if err := json.Unmarshal([]byte(`{
		"sessions": {
			"harness": {
				"providers": {
					"openCode": {
						"defaultModel": "openai/gpt-5.6-sol"
					}
				}
			}
		}
	}`), &payload); err != nil {
		t.Fatal(err)
	}

	var parsed Config
	if err := ConfigSchema.Parse(payload, &parsed); err != nil {
		t.Fatal(err)
	}
	if got := parsed.Sessions.Harness.DefaultModel(); got != "openai/gpt-5.6-sol" {
		t.Fatalf("default model = %q, want %q", got, "openai/gpt-5.6-sol")
	}
}

func TestConfigSchemaUsesSelectedPiDefaultModel(t *testing.T) {
	var parsed Config
	if err := ConfigSchema.Parse(map[string]any{
		"sessions": map[string]any{
			"harness": map[string]any{
				"defaults": map[string]any{"selected": "pi"},
				"providers": map[string]any{
					"openCode": map[string]any{"defaultModel": "openai/opencode-model"},
					"pi":       map[string]any{"defaultModel": "openai/pi-model"},
				},
			},
		},
	}, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Sessions.Harness.Defaults.Selected != HarnessPi {
		t.Fatalf("selected harness = %q", parsed.Sessions.Harness.Defaults.Selected)
	}
	if got := parsed.Sessions.Harness.DefaultModel(); got != "openai/pi-model" {
		t.Fatalf("default model = %q", got)
	}
}
