package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"holdfast/runner/internal/artifact"
	"holdfast/runner/internal/runner"
	"holdfast/runner/internal/runnerclient"
	"holdfast/runner/internal/sandbox"
	"holdfast/runner/internal/telemetry"
)

type configuration struct {
	Logs                    sandbox.LogPolicy          `json:"logs,omitempty"`
	RootDir                 string                     `json:"root_dir"`
	JournalPath             string                     `json:"journal_path"`
	ArtifactRoot            string                     `json:"artifact_root"`
	SigningKeyFile          string                     `json:"signing_key_file"`
	Sources                 map[string]string          `json:"sources"`
	Profiles                map[string]sandbox.Profile `json:"profiles"`
	Server                  runnerclient.ServerConfig  `json:"server"`
	DockerHost              string                     `json:"docker_host,omitempty"`
	VolumeSlots             []sandbox.VolumeSpec       `json:"volume_slots"`
	DockerBinary            string                     `json:"docker_binary,omitempty"`
	MaxArtifactBytes        int64                      `json:"max_artifact_bytes,omitempty"`
	AllowUnconditionalPatch bool                       `json:"allow_unconditional_patch,omitempty"`
	AllowTestBackend        bool                       `json:"allow_test_backend,omitempty"`
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		slog.Error("runner stopped", "error", err)
		os.Exit(1)
	}
}
func run(args []string) error {
	flags := flag.NewFlagSet("holdfast-runner", flag.ContinueOnError)
	operatorClose := flags.Bool("operator-close", false, "close a locally proven fault incident without starting the RPC server")
	operation := flags.String("operation", "", "operation named by the private consumed marker")
	reason := flags.String("reason", "", "operator resolution reason")
	marker := flags.String("fault-marker", "", "absolute consumed marker")
	allowFaults := flags.Bool("allow-fault-injection", false, "explicitly allow a private one-shot operator fault plan")
	faultFile := flags.String("fault-file", "", "absolute operator-only one-shot fault plan")
	configPath := flags.String("config", "", "path to operator-owned runner JSON configuration")
	otlpEndpoint := flags.String("otlp-traces-endpoint", "", "numeric loopback OTLP HTTP traces endpoint")
	piiEndpoint := flags.String("pii-endpoint", "", "numeric loopback PII redact endpoint")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if err := telemetry.ValidateTraceEndpoints(*otlpEndpoint, *piiEndpoint); err != nil {
		return err
	}
	if *configPath == "" || flags.NArg() != 0 {
		return errors.New("usage: holdfast-runner -config /absolute/path/runner.json")
	}
	file, err := os.Open(*configPath)
	if err != nil {
		return err
	}
	defer file.Close()
	var c configuration
	decoder := json.NewDecoder(io.LimitReader(file, 1<<20))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&c); err != nil {
		return err
	}
	var extra any
	if err = decoder.Decode(&extra); err != io.EOF {
		return errors.New("configuration must contain exactly one JSON object")
	}
	if *operatorClose {
		if *allowFaults || *faultFile != "" || *operation == "" || *reason == "" || *marker == "" || c.AllowTestBackend || len(c.VolumeSlots) == 0 {
			return errors.New("offline close requires a real pool and a scoped consumed marker")
		}
	} else if *operation != "" || *reason != "" || *marker != "" {
		return errors.New("operation, reason and marker require offline close")
	}
	if *allowFaults != (*faultFile != "") {
		return errors.New("fault injection requires both -allow-fault-injection and -fault-file")
	}
	var faults *faultController
	if *allowFaults {
		if c.AllowTestBackend {
			return errors.New("process fault acceptance requires the real Docker backend")
		}
		faults, err = loadFaultController(*faultFile, c.RootDir)
		if err != nil {
			return err
		}
	}
	keyInfo, err := os.Stat(c.SigningKeyFile)
	if err != nil {
		return err
	}
	if !keyInfo.Mode().IsRegular() || keyInfo.Mode().Perm()&0077 != 0 {
		return errors.New("signing key must be a private regular file (0600 or stricter)")
	}
	key, err := os.ReadFile(c.SigningKeyFile)
	if err != nil {
		return err
	}
	signer, err := runner.NewSigner(key)
	if err != nil {
		return err
	}
	if c.MaxArtifactBytes == 0 {
		c.MaxArtifactBytes = 64 << 20
	}
	store, err := artifact.NewLocalStore(c.ArtifactRoot, c.MaxArtifactBytes)
	if err != nil {
		return err
	}
	defer store.Close()
	docker := &sandbox.Docker{Host: c.DockerHost, Binary: c.DockerBinary, WorkspaceQuota: sandbox.FixedVolumeQuota{Slots: c.VolumeSlots}}
	var backend sandbox.Backend = docker
	var operatorFault func(string, runner.OperationRequest) error
	if faults != nil {
		operatorFault = faults.hit
		c.Server.OperatorFault = faults.hit
		docker.Fault = func(point string, s sandbox.JobSpec) error {
			return faults.hitContainer(point, runner.OperationRequest{WorkspaceRequest: runner.WorkspaceRequest{TenantID: s.TenantID, RunID: s.RunID, WorkspaceID: s.WorkspaceID, Epoch: s.Epoch}, OperationID: s.OperationID}, s.CreatedContainerID)
		}
	}
	if c.AllowTestBackend {
		slog.Warn("explicit no-process test backend enabled; no model or container verification claim is supported")
		backend = &sandbox.TestBackend{}
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err = backend.Check(ctx)
		cancel()
		if err != nil {
			return err
		}
		// A backend-specific quota verifier must be installed by deployment before
		// process admission. The default Docker adapter refuses unbounded volumes.
		slog.Info("process admission requires a verified fixed ext4 volume pool")
	}
	var metrics *telemetry.Telemetry
	if !*operatorClose {
		if *otlpEndpoint != "" {
			metrics, err = telemetry.SetupTraced(context.Background(), "holdfast-runner", *otlpEndpoint, *piiEndpoint)
		} else {
			// Pre-B6.1 path: exports straight to OTEL_EXPORTER_OTLP_TRACES_ENDPOINT with no PII stage.
			// runner_service.py strips that variable; only the -otlp-traces-endpoint/-pii-endpoint pair
			// keeps the PII sidecar on the export path.
			metrics, err = telemetry.Setup(context.Background(), "holdfast-runner", os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"))
		}
		if err != nil {
			return err
		}
		defer func() {
			ctx, end := context.WithTimeout(context.Background(), 5*time.Second)
			defer end()
			_ = metrics.Shutdown(ctx)
		}()
		address := os.Getenv("FORGE_METRICS_LISTEN")
		if address == "" {
			address = "127.0.0.1:8099"
		}
		stopMetrics, err := metrics.ServeMetrics(address)
		if err != nil {
			return err
		}
		defer func() {
			ctx, end := context.WithTimeout(context.Background(), 3*time.Second)
			defer end()
			_ = stopMetrics(ctx)
		}()
		c.Server.Telemetry = metrics
	}
	logPolicy, err := c.Logs.Normalize()
	if err != nil {
		return err
	}
	engine, err := runner.Open(runner.Config{AllowUnconditionalPatch: c.AllowUnconditionalPatch, Telemetry: metrics, RootDir: c.RootDir, JournalPath: c.JournalPath, Artifacts: store, Backend: backend, Signer: signer, Profiles: c.Profiles, Sources: c.Sources, VolumeSlots: c.VolumeSlots, OperatorFault: operatorFault, Logs: &logPolicy})
	if err != nil {
		return err
	}
	defer engine.Close()
	if *operatorClose {
		return closeIncident(engine, c.RootDir, *marker, *operation, *reason)
	}
	server, err := runnerclient.Serve(c.Server, engine)
	if err != nil {
		return err
	}
	slog.Info("runner listening", "address", server.Address(), "test_backend", c.AllowTestBackend)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- server.Wait() }()
	select {
	case <-ctx.Done():
		engine.BeginShutdown()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err = server.Close(shutdown); err != nil {
			return fmt.Errorf("runner RPC shutdown: %w", err)
		}
		return nil
	case err = <-done:
		return err
	}
}
