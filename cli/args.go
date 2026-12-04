package main

import (
	"strconv"
	"strings"
	"time"
)

const defaultTimeout = 5000 * time.Millisecond

type invocation struct {
	command    string
	args       []string
	title      *string
	id         *string
	beforeID   *string
	beforePath *string
	dshHome    *string
	endpoint   *string
	timeout    time.Duration
	json       bool
	help       bool
	version    bool
}

// parseArgs deliberately does not clean, trim, expand, stat, or otherwise
// interpret positional arguments, titles, or IDs. Only the target/option shape
// is validated here; the server owns the remaining business validation, and
// run() later resolves path arguments against the caller's working directory.
func parseArgs(args []string, goos string) (invocation, error) {
	in := invocation{timeout: defaultTimeout}
	var positional []string
	options := true
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if options && arg == "--" {
			options = false
			continue
		}
		if !options || arg == "-" || !strings.HasPrefix(arg, "-") {
			positional = append(positional, arg)
			continue
		}
		name, value, inline := strings.Cut(arg, "=")
		takeValue := func() (string, error) {
			if inline {
				return value, nil
			}
			if i+1 >= len(args) {
				return "", argumentError("%s requires a value", name)
			}
			i++
			return args[i], nil
		}
		switch name {
		case "--help", "-h", "--version", "-v", "--json":
			if inline {
				return in, argumentError("%s does not take a value", name)
			}
			switch name {
			case "--help", "-h":
				in.help = true
			case "--version", "-v":
				in.version = true
			case "--json":
				in.json = true
			}
		case "--title", "--id", "--before", "--before-path", "--before-id",
			"--dshHome", "--dsh-home", "--endpoint", "--pipe", "--socket", "--timeout":
			if name == "--pipe" && goos != "windows" {
				return in, argumentError("--pipe is available only on Windows; use --endpoint or --socket")
			}
			if name == "--socket" && goos == "windows" {
				return in, argumentError("--socket is unavailable on Windows; use --endpoint or --pipe")
			}
			v, err := takeValue()
			if err != nil {
				return in, err
			}
			switch name {
			case "--title":
				in.title = &v
			case "--id":
				if strings.TrimSpace(v) == "" {
					return in, argumentError("--id must not be blank")
				}
				in.id = &v
			case "--before", "--before-path":
				if strings.TrimSpace(v) == "" {
					return in, argumentError("%s must not be blank", name)
				}
				in.beforePath = &v
			case "--before-id":
				if strings.TrimSpace(v) == "" {
					return in, argumentError("--before-id must not be blank")
				}
				in.beforeID = &v
			case "--dshHome", "--dsh-home":
				if strings.TrimSpace(v) == "" {
					return in, argumentError("%s must not be blank", name)
				}
				in.dshHome = &v
			case "--endpoint", "--pipe", "--socket":
				if strings.TrimSpace(v) == "" {
					return in, argumentError("%s must not be blank", name)
				}
				in.endpoint = &v
			case "--timeout":
				in.timeout, err = parseTimeout(v)
				if err != nil {
					return in, err
				}
			}
		default:
			return in, argumentError("unknown option %q (use -- before a value beginning with -)", name)
		}
	}
	if in.help || in.version {
		return in, nil
	}
	if len(positional) == 0 {
		return in, argumentError("missing command (use --help for usage)")
	}
	in.command, in.args = positional[0], positional[1:]
	if in.command == "delete" || in.command == "rm" {
		in.command = "remove"
	}
	if err := in.checkShape(); err != nil {
		return in, err
	}
	return in, nil
}

// checkShape enforces the path-or-id contract: every command that names one
// workspace takes a positional path by default, or --id <id> instead of it.
func (in invocation) checkShape() error {
	switch in.command {
	case "add":
		if err := noID(in); err != nil {
			return err
		}
		return wantPositionals(in, 1, "--title <title>")
	case "list", "ping", "endpoint":
		if err := noID(in); err != nil {
			return err
		}
		return wantPositionals(in, 0)
	case "resolve":
		// resolve never creates, so it only ever takes a path.
		if err := noID(in); err != nil {
			return err
		}
		return wantPositionals(in, 1)
	case "get", "remove", "status":
		if in.id != nil {
			return wantPositionals(in, 0)
		}
		return wantPositionals(in, 1, "--id <id>")
	case "rename":
		if in.id != nil {
			return wantPositionals(in, 1, "a title")
		}
		return wantPositionals(in, 2, "a title")
	case "move":
		if in.id != nil {
			return wantPositionals(in, 0)
		}
		return wantPositionals(in, 1, "--id <id>")
	default:
		return argumentError("unknown command %q (use --help for usage)", in.command)
	}
}

func noID(in invocation) error {
	if in.id != nil {
		return argumentError("--id is not valid with %s", in.command)
	}
	return nil
}

func wantPositionals(in invocation, want int, hint ...string) error {
	if len(in.args) == want {
		return nil
	}
	if len(hint) > 0 {
		return argumentError("%s expects %d positional argument(s) (or %s), got %d", in.command, want, hint[0], len(in.args))
	}
	return argumentError("%s expects %d positional argument(s), got %d", in.command, want, len(in.args))
}

func (in invocation) validateOptions() error {
	if in.title != nil && in.command != "add" {
		return argumentError("--title is valid only with add")
	}
	if in.beforeID != nil && in.command != "move" {
		return argumentError("--before-id is valid only with move")
	}
	if in.beforePath != nil && in.command != "move" {
		return argumentError("--before is valid only with move")
	}
	if in.beforeID != nil && in.beforePath != nil {
		return argumentError("--before-id and --before are mutually exclusive")
	}
	return nil
}

func parseTimeout(value string) (time.Duration, error) {
	// Milliseconds are parsed here, not by a shell or time.ParseDuration. Reject
	// signs, suffixes, whitespace, zero, and durations that overflow int64.
	if value == "" {
		return 0, argumentError("--timeout requires a positive integer in milliseconds")
	}
	for _, c := range value {
		if c < '0' || c > '9' {
			return 0, argumentError("--timeout requires a positive integer in milliseconds")
		}
	}
	ms, err := strconv.ParseInt(value, 10, 64)
	if err != nil || ms <= 0 || ms > int64((1<<63-1)/time.Millisecond) {
		return 0, argumentError("--timeout must be positive milliseconds within the supported duration range")
	}
	return time.Duration(ms) * time.Millisecond, nil
}

// request maps the parsed invocation onto wire parameters. Paths are still raw
// here; run() resolves them to absolute paths before connecting.
func (in invocation) request() (string, map[string]string) {
	params := make(map[string]string)
	target := func() {
		if in.id != nil {
			params["id"] = *in.id
		} else {
			params["path"] = in.args[0]
		}
	}
	switch in.command {
	case "add":
		params["path"] = in.args[0]
		if in.title != nil {
			params["title"] = *in.title
		}
	case "resolve":
		params["path"] = in.args[0]
	case "get", "remove", "status":
		target()
	case "rename":
		target()
		if in.id != nil {
			params["title"] = in.args[0]
		} else {
			params["title"] = in.args[1]
		}
	case "move":
		target()
		if in.beforeID != nil {
			params["beforeId"] = *in.beforeID
		}
		if in.beforePath != nil {
			params["beforePath"] = *in.beforePath
		}
	}
	return "workspace." + in.command, params
}

// resolvePathParams turns the caller's relative path arguments into absolute
// paths. The Host has a different working directory, so this is the only place
// where the caller's own cwd can be applied; the server never guesses it.
func resolvePathParams(params map[string]string, absPath func(string) (string, error)) error {
	for _, key := range []string{"path", "beforePath"} {
		raw, ok := params[key]
		if !ok {
			continue
		}
		if raw == "" {
			return argumentError("%s must not be empty", key)
		}
		absolute, err := absPath(raw)
		if err != nil {
			return argumentError("cannot resolve %s to an absolute path: %v", key, err)
		}
		params[key] = absolute
	}
	return nil
}
