package main

import (
	"errors"
	"path"
	"reflect"
	"testing"
	"time"
)

func failureCode(t *testing.T, err error) int {
	t.Helper()
	var f *failure
	if !errors.As(err, &f) {
		t.Fatalf("expected CLI failure, got %v", err)
	}
	return f.code
}

// fakeAbs treats "/cwd" as the current directory with slash semantics, so
// request mapping is deterministic on every host without touching the real
// filesystem.
func fakeAbs(value string) (string, error) {
	if path.IsAbs(value) {
		return path.Clean(value), nil
	}
	return path.Join("/cwd", value), nil
}

func TestCommandsMapPathsByDefaultAndIDsOnRequest(t *testing.T) {
	cases := []struct {
		name   string
		args   []string
		method string
		params map[string]string
	}{
		{"add relative", []string{"add", "./does-not-exist/../raw"}, "workspace.add", map[string]string{"path": "./does-not-exist/../raw"}},
		{"add title", []string{"add", "dir/", "--title", "  padded title \t\n"}, "workspace.add", map[string]string{"path": "dir/", "title": "  padded title \t\n"}},
		{"add blank title", []string{"add", "dir", "--title="}, "workspace.add", map[string]string{"path": "dir", "title": ""}},
		{"add dash path", []string{"add", "--", "--json"}, "workspace.add", map[string]string{"path": "--json"}},
		{"add single dash", []string{"add", "-"}, "workspace.add", map[string]string{"path": "-"}},
		{"list", []string{"list"}, "workspace.list", map[string]string{}},
		{"get path", []string{"get", "  dir  "}, "workspace.get", map[string]string{"path": "  dir  "}},
		{"get id", []string{"get", "--id", "  id  "}, "workspace.get", map[string]string{"id": "  id  "}},
		{"remove path", []string{"remove", "dir"}, "workspace.remove", map[string]string{"path": "dir"}},
		{"remove id", []string{"remove", "--id=id"}, "workspace.remove", map[string]string{"id": "id"}},
		{"delete alias", []string{"delete", "dir"}, "workspace.remove", map[string]string{"path": "dir"}},
		{"rm alias id", []string{"rm", "--id", "id"}, "workspace.remove", map[string]string{"id": "id"}},
		{"rename path", []string{"rename", "dir", "  title  "}, "workspace.rename", map[string]string{"path": "dir", "title": "  title  "}},
		{"rename id", []string{"rename", "--id", "id", "  title  "}, "workspace.rename", map[string]string{"id": "id", "title": "  title  "}},
		{"rename terminator", []string{"rename", "dir", "--", "--timeout"}, "workspace.rename", map[string]string{"path": "dir", "title": "--timeout"}},
		{"move end", []string{"move", "dir"}, "workspace.move", map[string]string{"path": "dir"}},
		{"move id end", []string{"move", "--id", "id"}, "workspace.move", map[string]string{"id": "id"}},
		{"move before path", []string{"move", "dir", "--before", " next "}, "workspace.move", map[string]string{"path": "dir", "beforePath": " next "}},
		{"move before id", []string{"move", "dir", "--before-id", "next"}, "workspace.move", map[string]string{"path": "dir", "beforeId": "next"}},
		{"move mixed", []string{"--id", "id", "move", "--before", "next"}, "workspace.move", map[string]string{"id": "id", "beforePath": "next"}},
		{"resolve", []string{"resolve", `~\nonexistent\..\raw`}, "workspace.resolve", map[string]string{"path": `~\nonexistent\..\raw`}},
		{"status path", []string{"status", "dir"}, "workspace.status", map[string]string{"path": "dir"}},
		{"status id", []string{"status", "--id", "id"}, "workspace.status", map[string]string{"id": "id"}},
		{"ping", []string{"ping"}, "workspace.ping", map[string]string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in, err := parseArgs(tc.args, "windows")
			if err != nil {
				t.Fatal(err)
			}
			if err := in.validateOptions(); err != nil {
				t.Fatal(err)
			}
			method, params := in.request()
			if method != tc.method || !reflect.DeepEqual(params, tc.params) {
				t.Fatalf("got %s %#v, want %s %#v", method, params, tc.method, tc.params)
			}
			if tc.method == "workspace.ping" || tc.method == "workspace.list" {
				return
			}
			// Everything else must arrive at the server as an absolute path.
			if err := resolvePathParams(params, fakeAbs); err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"path", "beforePath"} {
				value, ok := params[key]
				if ok && !path.IsAbs(value) {
					t.Fatalf("%s did not become absolute: %q", key, value)
				}
			}
		})
	}
}

func TestRelativePathsBecomeAbsoluteBeforeSending(t *testing.T) {
	cases := []struct {
		name   string
		args   []string
		params map[string]string
	}{
		{"dot", []string{"remove", "."}, map[string]string{"path": "/cwd"}},
		{"dot slash", []string{"remove", "./"}, map[string]string{"path": "/cwd"}},
		{"relative", []string{"remove", "sub/../dir"}, map[string]string{"path": "/cwd/dir"}},
		{"absolute stays", []string{"remove", "/elsewhere/dir"}, map[string]string{"path": "/elsewhere/dir"}},
		{"before path", []string{"move", ".", "--before", "dir"}, map[string]string{"path": "/cwd", "beforePath": "/cwd/dir"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in, err := parseArgs(tc.args, "linux")
			if err != nil {
				t.Fatal(err)
			}
			_, params := in.request()
			if err := resolvePathParams(params, fakeAbs); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(params, tc.params) {
				t.Fatalf("got %#v, want %#v", params, tc.params)
			}
		})
	}
}

func TestEmptyPathIsRejectedBeforeConnecting(t *testing.T) {
	in, err := parseArgs([]string{"remove", ""}, "linux")
	if err != nil {
		t.Fatal(err)
	}
	_, params := in.request()
	if err := resolvePathParams(params, fakeAbs); err == nil || failureCode(t, err) != exitArgument {
		t.Fatalf("empty path: %v", err)
	}
	if params["path"] != "" {
		t.Fatalf("rejected path must not be rewritten: %q", params["path"])
	}
}

func TestGlobalOptionsAnywhereAndAliases(t *testing.T) {
	args := []string{"--timeout", "0123", "--json", "--dsh-home", "  ./home  ", "add", "--endpoint=\\\\.\\pipe\\custom", "raw", "--title", "  title  "}
	in, err := parseArgs(args, "windows")
	if err != nil {
		t.Fatal(err)
	}
	if !in.json || in.timeout != 123*time.Millisecond || *in.dshHome != "  ./home  " || *in.endpoint != `\\.\pipe\custom` || *in.title != "  title  " {
		t.Fatalf("unexpected options: %#v", in)
	}
	for _, tc := range []struct{ goos, flag string }{{"windows", "--pipe"}, {"linux", "--socket"}, {"darwin", "--socket"}} {
		in, err := parseArgs([]string{"endpoint", tc.flag, "value", "--dshHome=home"}, tc.goos)
		if err != nil || in.endpoint == nil || *in.endpoint != "value" || *in.dshHome != "home" {
			t.Fatalf("%s %s: %#v, %v", tc.goos, tc.flag, in, err)
		}
	}
}

func TestArgumentErrors(t *testing.T) {
	cases := [][]string{
		{}, {"unknown"}, {"add"}, {"add", "a", "b"}, {"list", "extra"}, {"rename", "id"}, {"rename", "id", "title", "extra"},
		{"get"}, {"get", "path", "--id", "id"}, {"remove"}, {"remove", "path", "--id", "id"}, {"move"}, {"move", "p", "--id", "i"},
		{"resolve"}, {"resolve", "--id", "id"}, {"status"}, {"status", "path", "--id", "id"}, {"ping", "--id", "id"},
		{"list", "--id", "id"}, {"add", "path", "--id", "id"}, {"ping", "extra"}, {"endpoint", "extra"},
		{"list", "--title", "title"}, {"add", "path", "--before", "id"}, {"move", "path", "--title", "title"},
		{"move", "path", "--before", "a", "--before-id", "b"}, {"rename", "--id", "id"},
		{"add", "--unknown"}, {"add", "path", "--title"}, {"ping", "--timeout"}, {"endpoint", "--endpoint"},
		{"endpoint", "--endpoint="}, {"endpoint", "--endpoint", " \t"}, {"endpoint", "--dshHome="}, {"endpoint", "--dsh-home", "\n"},
		{"list", "--json=true"}, {"-h=1"}, {"--version=false"}, {"add", "path", "--", "--json"},
		{"get", "--id", "  "}, {"get", "--id="}, {"move", "path", "--before-id", " "}, {"move", "path", "--before-path", "\t"},
		{"ping", "--timeout", "0"}, {"ping", "--timeout", "-1"}, {"ping", "--timeout", "1ms"}, {"ping", "--timeout", "1.5"},
		{"ping", "--timeout", " 1"}, {"ping", "--timeout", "+1"}, {"ping", "--timeout", "9223372036855"},
	}
	for _, args := range cases {
		t.Run(joinTestArgs(args), func(t *testing.T) {
			in, err := parseArgs(args, "windows")
			if err == nil {
				err = in.validateOptions()
			}
			if err == nil || failureCode(t, err) != exitArgument {
				t.Fatalf("%q: expected argument failure, got %v", args, err)
			}
		})
	}
	for _, tc := range []struct{ goos, alias string }{{"windows", "--socket"}, {"linux", "--pipe"}} {
		_, err := parseArgs([]string{"endpoint", tc.alias, "value"}, tc.goos)
		if err == nil || failureCode(t, err) != exitArgument {
			t.Fatalf("%s %s: %v", tc.goos, tc.alias, err)
		}
	}
}

func joinTestArgs(args []string) string {
	name := ""
	for _, arg := range args {
		name += "/" + arg
	}
	return name
}

func TestTimeoutAndMetadataOptions(t *testing.T) {
	in, err := parseArgs([]string{"ping"}, "linux")
	if err != nil || in.timeout != 5*time.Second {
		t.Fatalf("default timeout: %v, %v", in.timeout, err)
	}
	for _, arg := range []string{"1", "0005", "5000", "9223372036854"} {
		if _, err := parseTimeout(arg); err != nil {
			t.Fatalf("valid timeout %s: %v", arg, err)
		}
	}
	for _, arg := range []string{"", "0", "-1", "+1", "1ms", "1.0", "1e3", " 5 ", "99999999999999999999999"} {
		if _, err := parseTimeout(arg); err == nil {
			t.Fatalf("accepted invalid timeout %q", arg)
		}
	}
	for _, args := range [][]string{{"--help"}, {"-h"}, {"add", "--help"}, {"--version"}, {"-v"}, {"get", "--version"}} {
		in, err := parseArgs(args, "linux")
		if err != nil || (!in.help && !in.version) {
			t.Fatalf("%v: %#v, %v", args, in, err)
		}
	}
}
