import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
const [sdk, revision, output] = process.argv.slice(2)
const prebuilt = path.join(sdk, 'ndk', revision, 'toolchains', 'llvm', 'prebuilt')
const bin = path.join(prebuilt, readdirSync(prebuilt)[0], 'bin')
const cc = path.join(bin, process.platform === 'win32' ? 'clang.exe' : 'clang')
for (const [abi, arch, target] of [
    ['arm64-v8a', 'arm64', 'aarch64-linux-android'],
    ['armeabi-v7a', 'arm', 'armv7a-linux-androideabi'],
    ['x86_64', 'amd64', 'x86_64-linux-android'],
    ['x86', '386', 'i686-linux-android'],
]) {
    mkdirSync(path.join(output, abi), { recursive: true })
    const args = ['build', '-trimpath', '-tags', 'disable_libutp,nosqlite', '-buildmode=pie',
        '-ldflags=-s -w -extldflags=-Wl,-z,max-page-size=16384', '-o', path.join(output, abi, 'libdopamine_stream.so'), '.']
    const result = spawnSync(process.env.GO_BINARY || 'go', args, { stdio: 'inherit',
        env: { ...process.env, GOOS: 'android', GOARCH: arch, GOARM: '7', CGO_ENABLED: '1', CC: '"' + cc + '" --target=' + target + '24' } })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status || 1)
}
