import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(currentDir, '..');
const protoRoot = path.join(packageRoot, 'proto');
const outputRoot = path.join(packageRoot, 'src', 'generated');

function resolveTsProtoPlugin(startDir: string): string {
  const binaryName =
    process.platform === 'win32' ? 'protoc-gen-ts_proto.cmd' : 'protoc-gen-ts_proto';
  let dir = startDir;

  while (true) {
    const candidate = path.join(dir, 'node_modules', '.bin', binaryName);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  throw new Error(
    `Could not find ${binaryName} in node_modules/.bin starting from ${startDir}. Run pnpm install first.`
  );
}

function resolveProtocBinary(): string {
  if (process.env.PROTOC_PATH) {
    return process.env.PROTOC_PATH;
  }
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const candidates = [
    ...pathEntries.map((entry) => path.join(entry, 'protoc')),
    '/opt/homebrew/bin/protoc',
    '/usr/local/bin/protoc',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return 'protoc';
}

function collectProtoFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectProtoFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.proto')) {
      files.push(fullPath);
    }
  }

  return files;
}

function main(): void {
  const pluginPath = resolveTsProtoPlugin(packageRoot);
  const protocPath = resolveProtocBinary();
  const protoFiles = collectProtoFiles(protoRoot);

  if (protoFiles.length === 0) {
    throw new Error(`No .proto files found under ${protoRoot}`);
  }

  rmSync(outputRoot, { recursive: true, force: true });
  mkdirSync(outputRoot, { recursive: true });

  const tsProtoOpts = [
    'outputServices=grpc-js',
    'esModuleInterop=true',
    'env=node',
    'useOptionals=messages',
    'importSuffix=.js',
  ].join(',');

  execFileSync(
    protocPath,
    [
      `--plugin=protoc-gen-ts_proto=${pluginPath}`,
      `--ts_proto_out=${outputRoot}`,
      `--ts_proto_opt=${tsProtoOpts}`,
      `-I${protoRoot}`,
      ...protoFiles,
    ],
    { stdio: 'inherit' }
  );
}

main();
