SHELL := /bin/bash
GO ?= go

# Official protoc 36.1 release zip. The sha256 is the release integrity pin for
# protoc-36.1-linux-x86_64.zip published with protocolbuffers/protobuf v36.1.
HOLDFAST_PROTOC ?= $(HOME)/Desktop/holdfast-data/tools/protoc-36.1/bin/protoc
PROTOC_ZIP_URL := https://github.com/protocolbuffers/protobuf/releases/download/v36.1/protoc-36.1-linux-x86_64.zip
PROTOC_SHA256 := c4bc672d9d49214dc8cafdceadf4df92182d6ca8e3ec65a56b2d7de5602669b4
PROTOC_ROOT := $(HOME)/Desktop/holdfast-data/tools/protoc-36.1

export HOLDFAST_PROTOC
export GOTOOLCHAIN := local

.PHONY: test race vet build generate check-generated tools

tools:
	@set -eu; \
	mkdir -p "$(PROTOC_ROOT)"; \
	if "$(PROTOC_ROOT)/bin/protoc" --version 2>/dev/null | grep -qx 'libprotoc 36.1'; then \
	  echo 'protoc 36.1 already installed at $(PROTOC_ROOT)'; \
	else \
	  tmp=$$(mktemp -d); \
	  curl --fail --location --retry 3 --output "$$tmp/protoc.zip" "$(PROTOC_ZIP_URL)"; \
	  echo "$(PROTOC_SHA256)  $$tmp/protoc.zip" | sha256sum -c -; \
	  unzip -q -o "$$tmp/protoc.zip" -d "$(PROTOC_ROOT)"; \
	  rm -rf "$$tmp"; \
	  chmod a+x "$(PROTOC_ROOT)/bin/protoc"; \
	  "$(PROTOC_ROOT)/bin/protoc" --version | grep -qx 'libprotoc 36.1'; \
	fi; \
	"$(PROTOC_ROOT)/bin/protoc" --version

test:
	$(GO) test ./...

race:
	$(GO) test -race ./...

vet:
	$(GO) vet ./...

build:
	$(GO) build -o bin/ ./cmd/...

generate: tools
	$(GO) generate ./proto/runner/v1

check-generated: tools
	sh proto/check-generated.sh
