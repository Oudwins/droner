package backends

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/internals/env"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
)

//go:embed pi_extension.js
var piExtension []byte

var execLookPath = exec.LookPath

type piInputEnvelope struct {
	Version               int            `json:"version"`
	Kind                  string         `json:"kind"`
	Text                  string         `json:"text,omitempty"`
	Files                 []string       `json:"files,omitempty"`
	Images                []piInputImage `json:"images,omitempty"`
	ExpandPromptTemplates bool           `json:"expandPromptTemplates"`
}

type piInputImage struct {
	MIMEType string `json:"mimeType"`
	Data     string `json:"data"`
}

func resolvePiRuntime() (string, string, error) {
	piPath, err := execLookPath("pi")
	if err != nil {
		return "", "", errors.New("pi executable not found in PATH")
	}
	extensionPath, err := materializePiExtension()
	if err != nil {
		return "", "", fmt.Errorf("failed to materialize pi extension: %w", err)
	}
	return piPath, extensionPath, nil
}

func materializePiExtension() (string, error) {
	cacheDir, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(piExtension)
	dir := filepath.Join(cacheDir, "droner", "pi", "extensions")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	path := filepath.Join(dir, hex.EncodeToString(digest[:])+".js")
	if _, err := os.Stat(path); err == nil {
		return path, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	temporary, err := os.CreateTemp(dir, ".extension-*.js")
	if err != nil {
		return "", err
	}
	temporaryPath := temporary.Name()
	defer os.Remove(temporaryPath)
	if _, err := temporary.Write(piExtension); err != nil {
		temporary.Close()
		return "", err
	}
	if err := temporary.Chmod(0o644); err != nil {
		temporary.Close()
		return "", err
	}
	if err := temporary.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(temporaryPath, path); err != nil {
		if _, statErr := os.Stat(path); statErr == nil {
			return path, nil
		}
		return "", err
	}
	return path, nil
}

func writePiInput(streamID string, agentConfig AgentConfig) (string, error) {
	envelope, err := newPiInputEnvelope(agentConfig)
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(envelope)
	if err != nil {
		return "", err
	}
	cacheDir, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(cacheDir, "droner", "pi", "input")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, streamID+".json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return "", err
	}
	return path, nil
}

func newPiInputEnvelope(agentConfig AgentConfig) (piInputEnvelope, error) {
	envelope := piInputEnvelope{Version: 1, Kind: "user_input", ExpandPromptTemplates: true}
	parts := []messages.MessagePart(nil)
	if agentConfig.Command != nil && agentConfig.Command.HasContent() {
		envelope.Text = agentConfig.Command.InvocationText()
		parts = agentConfig.Command.Parts
	} else if agentConfig.Message != nil {
		parts = agentConfig.Message.Parts
		for _, part := range parts {
			switch part.Type {
			case messages.PartTypeText:
				envelope.Text += part.Text
			case messages.PartTypeFile:
				if part.File != nil && part.File.Source != nil {
					value := ""
					if part.File.Source.Text != nil {
						value = part.File.Source.Text.Value
					}
					if value == "" {
						value = "@" + part.File.Source.Path
					}
					envelope.Text += value
				}
			}
		}
	}
	for _, part := range parts {
		if part.Type != messages.PartTypeFile || part.File == nil {
			continue
		}
		if part.File.Source != nil {
			envelope.Files = append(envelope.Files, part.File.Source.Path)
			continue
		}
		if part.File.URL == nil {
			continue
		}
		image, err := piImageFromDataURL(part.File.Mime, *part.File.URL)
		if err != nil {
			return piInputEnvelope{}, err
		}
		envelope.Images = append(envelope.Images, image)
	}
	return envelope, nil
}

func piImageFromDataURL(expectedMIME string, raw string) (piInputImage, error) {
	metadata, data, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(raw), "data:"), ",")
	if !ok || data == "" {
		return piInputImage{}, errors.New("invalid image data URL")
	}
	mimeType, encoding, ok := strings.Cut(metadata, ";")
	if !ok || encoding != "base64" || !strings.EqualFold(strings.TrimSpace(mimeType), strings.TrimSpace(expectedMIME)) {
		return piInputImage{}, errors.New("invalid image data URL")
	}
	return piInputImage{MIMEType: strings.TrimSpace(mimeType), Data: data}, nil
}

func tmuxPiAttachCommand(piPath string, extensionPath string, inputPath string, session sessions.State, agentConfig AgentConfig) string {
	args := []string{
		"DRONER_SESSION_ID=" + shellQuote(session.StreamID),
		"DRONER_AGENT_STATE_URL=" + shellQuote(env.Get().BASE_URL+"/_session/agent-state"),
		shellQuote(piPath),
		"--continue",
		"--extension", shellQuote(extensionPath),
	}
	if strings.TrimSpace(agentConfig.Model) != "" {
		args = append(args, "--model", shellQuote(agentConfig.Model))
	}
	if inputPath != "" {
		args = append(args, shellQuote("/droner-start "+inputPath))
	}
	return strings.Join(args, " ") + `; exec "${SHELL:-/bin/sh}"`
}

func (l LocalBackend) createTmuxPiSession(session sessions.State, agentConfig AgentConfig, includeInput bool) error {
	piPath, extensionPath, err := resolvePiRuntime()
	if err != nil {
		return err
	}
	inputPath := ""
	if includeInput && opencodeInputHasContent(agentConfig) {
		inputPath, err = writePiInput(session.StreamID, agentConfig)
		if err != nil {
			return fmt.Errorf("failed to write pi initial input: %w", err)
		}
	}
	args := []string{"new-session", "-d", "-s", session.TmuxSessionName, "-n", "pi", "-c", session.WorktreePath, "sh", "-lc", tmuxPiAttachCommand(piPath, extensionPath, inputPath, session, agentConfig)}
	command := execCommand("tmux", args...)
	if output, err := command.CombinedOutput(); err != nil {
		if inputPath != "" {
			_ = os.Remove(inputPath)
		}
		return fmt.Errorf("failed to create tmux pi session: %s", strings.TrimSpace(string(output)))
	}
	return nil
}
