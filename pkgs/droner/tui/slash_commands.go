package tui

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
	"github.com/Oudwins/droner/pkgs/droner/internals/timeouts"
)

type slashCommand struct {
	Name        string
	Description string
}

var execSlashCommand = exec.CommandContext

type piCommandsResponse struct {
	ID      string          `json:"id"`
	Success bool            `json:"success"`
	Error   json.RawMessage `json:"error"`
	Data    struct {
		Commands []struct {
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"commands"`
	} `json:"data"`
}

func loadGlobalOpencodeSlashCommands() ([]slashCommand, error) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return loadSlashCommandsFromDir(filepath.Join(homeDir, ".config", "opencode", "commands"))
}

func loadPiSlashCommands(repoPath string) ([]slashCommand, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeouts.SecondDefault)
	defer cancel()
	cmd := execSlashCommand(ctx, "pi", "--mode", "rpc", "--no-session")
	cmd.Dir = repoPath
	cmd.Stdin = strings.NewReader("{\"id\":\"droner-commands\",\"type\":\"get_commands\"}\n")
	output, err := cmd.Output()
	if err != nil {
		if ctx.Err() != nil {
			return nil, fmt.Errorf("pi command discovery timed out: %w", ctx.Err())
		}
		return nil, fmt.Errorf("failed to discover pi commands: %w", err)
	}
	scanner := bufio.NewScanner(strings.NewReader(string(output)))
	for scanner.Scan() {
		var response piCommandsResponse
		if json.Unmarshal(scanner.Bytes(), &response) != nil || response.ID != "droner-commands" {
			continue
		}
		if !response.Success {
			return nil, fmt.Errorf("pi command discovery failed: %s", response.Error)
		}
		commands := make([]slashCommand, 0, len(response.Data.Commands))
		for _, command := range response.Data.Commands {
			name := strings.TrimSpace(command.Name)
			if name == "" {
				continue
			}
			commands = append(commands, slashCommand{Name: name, Description: command.Description})
		}
		sort.Slice(commands, func(i int, j int) bool { return commands[i].Name < commands[j].Name })
		return commands, nil
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return nil, errors.New("pi command discovery returned no response")
}

func loadSlashCommandsFromDir(dir string) ([]slashCommand, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	commands := make([]slashCommand, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".md" {
			continue
		}
		name := strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name()))
		if strings.TrimSpace(name) == "" {
			continue
		}
		description := ""
		contents, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err == nil {
			description = parseSlashCommandDescription(string(contents))
		}
		commands = append(commands, slashCommand{Name: name, Description: description})
	}
	sort.Slice(commands, func(i int, j int) bool {
		return commands[i].Name < commands[j].Name
	})
	return commands, nil
}

func parseSlashCommandDescription(contents string) string {
	trimmed := strings.TrimSpace(contents)
	if !strings.HasPrefix(trimmed, "---") {
		return ""
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) < 3 || strings.TrimSpace(lines[0]) != "---" {
		return ""
	}
	for _, line := range lines[1:] {
		line = strings.TrimSpace(line)
		if line == "---" {
			return ""
		}
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		if strings.TrimSpace(key) == "description" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func lookupSlashCommand(rawInput string, commands []slashCommand) (slashCommand, bool) {
	name, _, ok := splitLeadingSlashCommand(rawInput)
	if !ok {
		return slashCommand{}, false
	}
	for _, command := range commands {
		if command.Name == name {
			return command, true
		}
	}
	return slashCommand{}, false
}

func splitLeadingSlashCommand(rawInput string) (name string, arguments string, ok bool) {
	if !strings.HasPrefix(rawInput, "/") {
		return "", "", false
	}
	runes := []rune(rawInput)
	end := 1
	for end < len(runes) && runes[end] != ' ' && runes[end] != '\t' && runes[end] != '\n' {
		end++
	}
	if end <= 1 {
		return "", "", false
	}
	name = string(runes[1:end])
	if end == len(runes) {
		return name, "", true
	}
	arguments = string(runes[end:])
	if arguments != "" {
		arguments = string([]rune(arguments)[1:])
	}
	return name, arguments, true
}

func commandInvocationFromPrompt(rawInput string, prompt *messages.Message, commands []slashCommand) *messages.CommandInvocation {
	command, ok := lookupSlashCommand(rawInput, commands)
	if !ok {
		return nil
	}
	_, arguments, _ := splitLeadingSlashCommand(rawInput)
	parts := make([]messages.MessagePart, 0)
	if prompt != nil {
		for _, part := range prompt.Parts {
			if part.Type != messages.PartTypeFile {
				continue
			}
			parts = append(parts, part)
		}
	}
	return &messages.CommandInvocation{
		Name:      command.Name,
		Arguments: arguments,
		Parts:     parts,
	}
}
