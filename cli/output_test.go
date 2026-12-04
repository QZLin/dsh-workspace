package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestResultFormatsAndJSONPayloads(t *testing.T) {
	cases := []struct {
		in    invocation
		raw   string
		human string
	}{
		{invocation{command: "add"}, `{"id":"id","path":"~/raw","title":"  title  "}`, "ID: id\nTitle:   title  \nPath: ~/raw\n"},
		{invocation{command: "rename", args: []string{"relative"}}, `{"id":"id","path":"relative","title":"new"}`, "ID: id\nTitle: new\nPath: relative\n"},
		{invocation{command: "resolve", args: []string{"/raw"}}, "null", "No workspace owns this path.\n"},
		{invocation{command: "resolve", args: []string{"/raw"}}, `{"id":"id","path":"raw","title":"title"}`, "ID: id\nTitle: title\nPath: raw\n"},
		{invocation{command: "list"}, `[]`, "No workspaces.\n"},
		{invocation{command: "list"}, `[{"id":"id","path":"path","title":"title"}]`, "ID\tTITLE\tPATH\nid\ttitle\tpath\n"},
		{invocation{command: "get", args: []string{"/path"}}, `{"id":"id","path":"path","title":"title","createdAt":"2026-01-02T03:04:05.000Z","updatedAt":"2026-01-02T03:04:05.000Z","sessionIds":["s1","s2"]}`, "ID: id\nTitle: title\nPath: path\nCreated: 2026-01-02T03:04:05.000Z\nUpdated: 2026-01-02T03:04:05.000Z\nSessions: s1, s2\n"},
		{invocation{command: "remove", args: []string{"/path"}}, `{"id":"id","deleted":true}`, "Removed workspace id.\n"},
		{invocation{command: "remove", args: []string{"/gone"}}, `{"id":null,"deleted":false}`, "No workspace owns this path: /gone\n"},
		{invocation{command: "remove", id: strptr("unknown")}, `{"id":null,"deleted":false}`, "Workspace unknown was not registered.\n"},
		{invocation{command: "move", args: []string{"/path"}}, `{"order":["b","a"]}`, "Order: b, a\n"},
		{invocation{command: "move", args: []string{"/path"}}, `{"order":[]}`, "Order: \n"},
		{invocation{command: "status", args: []string{"/path"}}, `{"id":"id","status":"ok"}`, "id: ok\n"},
		{invocation{command: "status", id: strptr("id")}, `{"id":"id","status":"missing-dir"}`, "id: missing-dir\n"},
		{invocation{command: "ping"}, `{"service":"dsh-workspace","protocolVersion":2,"profile":null}`, "dsh-workspace (protocol 2, profile (none))\n"},
		{invocation{command: "ping"}, `{"service":"dsh-workspace","protocolVersion":2,"profile":"desktop"}`, "dsh-workspace (protocol 2, profile desktop)\n"},
	}
	for i, tc := range cases {
		t.Run(fmt.Sprintf("%s/%d", tc.in.command, i), func(t *testing.T) {
			output, err := formatResult(tc.in, json.RawMessage(tc.raw))
			if err != nil || string(output) != tc.human {
				t.Fatalf("human got %q, %v; want %q", output, err, tc.human)
			}
			jsonIn := tc.in
			jsonIn.json = true
			output, err = formatResult(jsonIn, json.RawMessage(tc.raw))
			if err != nil || string(output) != tc.raw+"\n" {
				t.Fatalf("JSON got %q, %v; want %q", output, err, tc.raw+"\n")
			}
		})
	}
}

func TestMalformedResultShapesAreProtocolErrors(t *testing.T) {
	cases := []struct{ command, raw string }{
		{"add", `null`}, {"add", `{}`}, {"add", `{"id":"id","path":"raw","title":null}`}, {"add", `{"id":1,"path":"raw","title":"title"}`},
		{"rename", `[]`}, {"resolve", `false`}, {"list", `null`}, {"list", `{}`}, {"list", `[null]`}, {"list", `[{"id":"id"}]`},
		{"get", `{"id":"id","path":"raw","title":"title"}`},
		{"get", `{"id":"id","path":"raw","title":"title","createdAt":1,"updatedAt":"date","sessionIds":[]}`},
		{"get", `{"id":"id","path":"raw","title":"title","createdAt":"date","updatedAt":"date","sessionIds":[null]}`},
		{"remove", `{"id":"id"}`}, {"remove", `{"id":"id","deleted":null}`}, {"remove", `{"id":"id","deleted":"false"}`},
		{"remove", `{"deleted":true}`},
		{"move", `{}`}, {"move", `{"order":null}`}, {"move", `{"order":[1]}`}, {"move", `{"order":[null]}`},
		{"status", `{"id":"id","status":"unknown"}`}, {"status", `{"id":"id","status":null}`},
		{"ping", `{"service":"wrong","protocolVersion":2,"profile":null}`},
		{"ping", `{"service":"dsh-workspace","protocolVersion":1,"profile":null}`},
		{"ping", `{"service":"dsh-workspace","protocolVersion":2}`},
		{"ping", `{"service":"dsh-workspace","protocolVersion":2,"profile":{}}`},
	}
	for i, tc := range cases {
		for _, jsonMode := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/%d/json=%t", tc.command, i, jsonMode), func(t *testing.T) {
				output, err := formatResult(invocation{command: tc.command, json: jsonMode}, json.RawMessage(tc.raw))
				if err == nil || failureCode(t, err) != exitProtocol || len(output) != 0 {
					t.Fatalf("malformed result %s: %q, %v", tc.raw, output, err)
				}
			})
		}
	}
}

func TestEndpointJSONAndCompactionPreserveStrings(t *testing.T) {
	endpoint := `\\.\pipe\name with spaces`
	output, err := formatEndpoint(endpoint, false)
	if err != nil || string(output) != endpoint+"\n" {
		t.Fatalf("human endpoint: %q, %v", output, err)
	}
	output, err = formatEndpoint(endpoint, true)
	var parsed string
	if err != nil || json.Unmarshal(output, &parsed) != nil || parsed != endpoint {
		t.Fatalf("JSON endpoint: %q, %v", output, err)
	}
	raw := ` { "id":"id", "path":"/a/../b", "title":"  padded  " } `
	output, err = formatResult(invocation{command: "add", json: true}, json.RawMessage(raw))
	if err != nil || string(output) != `{"id":"id","path":"/a/../b","title":"  padded  "}`+"\n" || strings.Contains(string(output), "jsonrpc") {
		t.Fatalf("JSON payload: %q, %v", output, err)
	}
}
