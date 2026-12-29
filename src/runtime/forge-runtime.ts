export class ForgeRuntime {
  public readonly dataDir: string;
  public readonly workspaceRoot: string;
  constructor(private readonly opts: { dataDir: string; workspaceRoot: string }) {
    this.dataDir = opts.dataDir;
    this.workspaceRoot = opts.workspaceRoot;
  }
  async bootRecoverySweep(): Promise<unknown[]> { return []; }
}
