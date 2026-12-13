package sandboxd

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestOutputBufferKeepsUTF8CharactersWhole(t *testing.T) {
	b := NewOutputBuffer(1 << 20)
	msg := []byte("测试 ok 中文")
	// Feed one byte at a time so every multi-byte character is split.
	for i := range msg {
		b.Write("stdout", msg[i:i+1])
	}
	chunks, _, _ := b.Since(0)
	var sb strings.Builder
	for _, c := range chunks {
		if !utf8.ValidString(c.Data) {
			t.Fatalf("chunk %q is not valid UTF-8", c.Data)
		}
		sb.WriteString(c.Data)
	}
	if sb.String() != string(msg) {
		t.Fatalf("got %q, want %q", sb.String(), msg)
	}
}

func TestOutputBufferFlushesTruncatedCharacterOnClose(t *testing.T) {
	b := NewOutputBuffer(1 << 20)
	b.Write("stdout", []byte("a\xe6\xb5")) // "a" + first two bytes of 测
	if chunks, _, _ := b.Since(0); len(chunks) != 1 || chunks[0].Data != "a" {
		t.Fatalf("before close: %+v", chunks)
	}
	b.Close()
	chunks, _, closed := b.Since(0)
	if !closed || len(chunks) != 2 || chunks[1].Data != "\xe6\xb5" || chunks[1].Offset != 1 {
		t.Fatalf("after close: %+v closed=%v", chunks, closed)
	}
}
