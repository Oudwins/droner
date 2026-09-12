package backends

import (
	"strings"
	"testing"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
)

func TestNewPiInputEnvelopePreservesTextFilesAndImages(t *testing.T) {
	dataURL := "data:image/png;base64,ZmFrZQ=="
	envelope, err := newPiInputEnvelope(AgentConfig{Message: &messages.Message{Parts: []messages.MessagePart{
		messages.NewTextPart("inspect "),
		{
			Type: messages.PartTypeFile,
			File: &messages.FilePartData{
				Filename: "README.md",
				Source: &messages.FilePartSourceData{
					Type: "file",
					Path: "README.md",
					Text: &messages.FilePartSourceTextData{Value: "@README.md"},
				},
			},
		},
		messages.NewDataURLFilePart("image/png", "shot.png", dataURL),
	}}})
	if err != nil {
		t.Fatalf("newPiInputEnvelope: %v", err)
	}
	if envelope.Text != "inspect @README.md" {
		t.Fatalf("text = %q", envelope.Text)
	}
	if len(envelope.Files) != 1 || envelope.Files[0] != "README.md" {
		t.Fatalf("files = %#v", envelope.Files)
	}
	if len(envelope.Images) != 1 || envelope.Images[0].MIMEType != "image/png" || envelope.Images[0].Data != "ZmFrZQ==" {
		t.Fatalf("images = %#v", envelope.Images)
	}
	if !envelope.ExpandPromptTemplates {
		t.Fatal("expected prompt expansion")
	}
}

func TestNewPiInputEnvelopeUsesCommandInvocation(t *testing.T) {
	envelope, err := newPiInputEnvelope(AgentConfig{Command: &messages.CommandInvocation{
		Name:      "review",
		Arguments: "check @README.md",
		Parts:     []messages.MessagePart{messages.NewFilePart("README.md")},
	}})
	if err != nil {
		t.Fatalf("newPiInputEnvelope: %v", err)
	}
	if envelope.Text != "/review check @README.md" {
		t.Fatalf("text = %q", envelope.Text)
	}
	if len(envelope.Files) != 1 || envelope.Files[0] != "README.md" {
		t.Fatalf("files = %#v", envelope.Files)
	}
}

func TestTmuxPiAttachCommandUsesNativeContinueAndBridge(t *testing.T) {
	command := tmuxPiAttachCommand(
		"/usr/local/bin/pi",
		"/tmp/droner extension.js",
		"/tmp/input file.json",
		sessions.State{StreamID: "stream-1"},
		AgentConfig{Harness: conf.HarnessPi, Model: "openai/gpt-5.6-sol"},
	)
	for _, expected := range []string{
		"'/usr/local/bin/pi' --continue",
		"--extension '/tmp/droner extension.js'",
		"--model 'openai/gpt-5.6-sol'",
		"'/droner-start /tmp/input file.json'",
		"DRONER_SESSION_ID='stream-1'",
		"/_session/agent-state",
	} {
		if !strings.Contains(command, expected) {
			t.Fatalf("command %q does not contain %q", command, expected)
		}
	}
}

func TestResolvePiRuntimeFailsWhenPiIsMissing(t *testing.T) {
	original := execLookPath
	execLookPath = func(string) (string, error) { return "", &missingExecutableError{} }
	t.Cleanup(func() { execLookPath = original })

	_, _, err := resolvePiRuntime()
	if err == nil || err.Error() != "pi executable not found in PATH" {
		t.Fatalf("error = %v", err)
	}
}

type missingExecutableError struct{}

func (*missingExecutableError) Error() string { return "missing" }
