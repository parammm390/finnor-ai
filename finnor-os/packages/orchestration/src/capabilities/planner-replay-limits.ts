// The integrated planner spans over 1,050 inputs. Bound the file count
// independently of the source bytes and serialized manifest size.
export const replayLimits = { files: 1152, sourceBytes: 16 * 1024 * 1024, manifestBytes: 256 * 1024 } as const;
