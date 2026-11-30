package runnerclient

import (
	"context"
	"io"
	"time"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/runner"
	pb "holdfast/runner/proto/runner/v1"
)

type rpcServer struct {
	pb.UnimplementedRunnerServiceServer
	service          runner.Service
	fault            func(string, runner.OperationRequest) error
	maxOperationTime time.Duration
	chunkBytes       int
}

func (s *rpcServer) PrepareWorkspace(ctx context.Context, v *pb.PrepareWorkspaceRequest) (*pb.Workspace, error) {
	if v == nil {
		return nil, domain.ErrInvalid
	}
	r, err := fromBinding(v.Binding)
	if err != nil {
		return nil, err
	}
	w, err := s.service.PrepareWorkspace(ctx, runner.PrepareRequest{WorkspaceRequest: r, SourceID: v.SourceId, ProfileID: v.ProfileId})
	if err != nil {
		return nil, err
	}
	return workspace(w), nil
}
func (s *rpcServer) AdoptWorkspace(ctx context.Context, v *pb.WorkspaceRequest) (*pb.StopReceipt, error) {
	if v == nil {
		return nil, domain.ErrInvalid
	}
	r, err := fromBinding(v.Binding)
	if err != nil {
		return nil, err
	}
	receipt, err := s.service.AdoptWorkspace(ctx, r)
	if err != nil {
		return nil, err
	}
	return stopReceipt(receipt), nil
}
func (s *rpcServer) StartOperation(ctx context.Context, v *pb.StartOperationRequest) (*pb.Operation, error) {
	r, err := fromStart(v)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	if !r.Deadline.After(now) || r.Deadline.After(now.Add(s.maxOperationTime)) {
		return nil, domain.ErrInvalid
	}
	o, err := s.service.StartOperation(ctx, r)
	if err != nil {
		return nil, err
	}
	if s.fault != nil {
		if err = s.fault("after_start_acceptance", r); err != nil {
			return nil, err
		}
	}
	return operation(o)
}
func (s *rpcServer) InspectOperation(ctx context.Context, v *pb.InspectOperationRequest) (*pb.Operation, error) {
	r, err := inspectRequest(v)
	if err != nil {
		return nil, err
	}
	o, err := s.service.InspectOperation(ctx, r)
	if err != nil {
		return nil, err
	}
	if s.fault != nil && o.Status.Terminal() && o.Receipt.SHA256 != "" {
		if err = s.fault("after_terminal_commit", o.Request); err != nil {
			return nil, err
		}
	}
	return operation(o)
}
func (s *rpcServer) CancelOperation(ctx context.Context, v *pb.InspectOperationRequest) (*pb.Operation, error) {
	r, err := inspectRequest(v)
	if err != nil {
		return nil, err
	}
	o, err := s.service.CancelOperation(ctx, r)
	if err != nil {
		return nil, err
	}
	return operation(o)
}
func (s *rpcServer) StopWorkspace(ctx context.Context, v *pb.WorkspaceRequest) (*pb.StopReceipt, error) {
	if v == nil {
		return nil, domain.ErrInvalid
	}
	r, err := fromBinding(v.Binding)
	if err != nil {
		return nil, err
	}
	receipt, err := s.service.StopWorkspace(ctx, r)
	if err != nil {
		return nil, err
	}
	return stopReceipt(receipt), nil
}
func (s *rpcServer) SealSnapshot(ctx context.Context, v *pb.WorkspaceRequest) (*pb.Snapshot, error) {
	if v == nil {
		return nil, domain.ErrInvalid
	}
	r, err := fromBinding(v.Binding)
	if err != nil {
		return nil, err
	}
	snapshot, err := s.service.SealSnapshot(ctx, r)
	if err != nil {
		return nil, err
	}
	return &pb.Snapshot{Workspace: workspace(snapshot.Workspace), Sha256: snapshot.Hash, Artifact: artifactRef(snapshot.Artifact)}, nil
}
func (s *rpcServer) GetArtifact(req *pb.GetArtifactRequest, stream pb.RunnerService_GetArtifactServer) error {
	if req == nil || s.chunkBytes < 1 {
		return domain.ErrInvalid
	}
	binding, err := fromBinding(req.Binding)
	if err != nil {
		return err
	}
	body, err := s.service.GetArtifact(stream.Context(), runner.ArtifactRequest{WorkspaceRequest: binding, Ref: fromArtifact(req.Ref)})
	if err != nil {
		return err
	}
	defer body.Close()
	buf := make([]byte, s.chunkBytes)
	for {
		if err = stream.Context().Err(); err != nil {
			return err
		}
		n, readErr := body.Read(buf)
		if n > 0 {
			if err = stream.Send(&pb.Chunk{Data: append([]byte(nil), buf[:n]...)}); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}
func (s *rpcServer) ReleaseWorkspace(ctx context.Context, v *pb.WorkspaceRequest) (*pb.ReleaseResult, error) {
	if v == nil {
		return nil, domain.ErrInvalid
	}
	r, err := fromBinding(v.Binding)
	if err != nil {
		return nil, err
	}
	result, err := s.service.ReleaseWorkspace(ctx, r)
	if err != nil {
		return nil, err
	}
	return &pb.ReleaseResult{WorkspaceId: id(result.WorkspaceID), Released: result.Released}, nil
}
func inspectRequest(v *pb.InspectOperationRequest) (runner.InspectRequest, error) {
	if v == nil || fromID(v.OperationId).Validate() != nil {
		return runner.InspectRequest{}, domain.ErrInvalid
	}
	r, err := fromBinding(v.Binding)
	if err != nil {
		return runner.InspectRequest{}, err
	}
	return runner.InspectRequest{WorkspaceRequest: r, OperationID: fromID(v.OperationId)}, nil
}
