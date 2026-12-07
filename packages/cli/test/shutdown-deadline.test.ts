import { expect, test } from "bun:test"
import path from "node:path"

// Windows cannot catch SIGTERM: the process ends at once, so there is no teardown to bound.
const posix = test.skipIf(process.platform === "win32")

posix("exits when teardown outlives the deadline and names what is pending", async () => {
  await hang(200, async (proc, pid) => {
    proc.kill("SIGTERM")
    const stderr = await new Response(proc.stderr).text()
    expect(stderr).toContain("shutdown did not finish within 200ms")
    expect(stderr).toContain("layer test/Hung releasing")
    expect(stderr).toContain(`child ${pid} running: ${process.execPath} -e setInterval`)
    expect(await proc.exited).toBe(1)
  })
})

posix("a second signal during teardown reports and exits without waiting for the deadline", async () => {
  await hang(60_000, async (proc, pid) => {
    const start = Date.now()
    proc.kill("SIGTERM")
    await Bun.sleep(50)
    proc.kill("SIGINT")
    const stderr = await new Response(proc.stderr).text()
    expect(stderr).toContain("received SIGINT again during shutdown")
    expect(stderr).toContain("layer test/Hung releasing")
    expect(stderr).toContain(`child ${pid} running:`)
    expect(await proc.exited).toBe(1)
    expect(Date.now() - start).toBeLessThan(10_000)
  })
})

posix("reports the original hangup when a terminal-initiated teardown starts", async () => {
  const ready = Promise.withResolvers<number>()
  const decoder = new TextDecoder()
  let output = ""
  let child = 0
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/shutdown-hang.ts"), "200"], {
    cwd: path.join(import.meta.dir, ".."),
    terminal: {
      data(_terminal, bytes) {
        output += decoder.decode(bytes, { stream: true })
        const match = /SHUTDOWN_READY (\d+)\r?\n/.exec(output)
        if (match) ready.resolve(Number(match[1]))
      },
    },
  })
  try {
    child = await Promise.race([ready.promise, proc.exited.then(() => 0)])
    expect(child).toBeGreaterThan(0)
    proc.kill("SIGHUP")
    expect(await proc.exited).toBe(1)
    expect(output).toMatch(/shutdown started \{\s+signal: "SIGHUP"/)
    expect(output).toContain("shutdown did not finish within 200ms")
  } finally {
    proc.kill("SIGKILL")
    proc.terminal?.close()
    kill(child)
  }
})

async function hang(
  deadline: number,
  body: (proc: Bun.Subprocess<"ignore", "pipe", "pipe">, pid: number) => Promise<void>,
) {
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/shutdown-hang.ts"), String(deadline)], {
    cwd: path.join(import.meta.dir, ".."),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const pid = Number((await readLine(proc.stdout, "SHUTDOWN_READY "))?.split(" ")[1])
  try {
    expect(pid).toBeGreaterThan(0)
    await body(proc, pid)
  } finally {
    proc.kill("SIGKILL")
    kill(pid)
  }
}

async function readLine(stream: ReadableStream<Uint8Array>, prefix: string) {
  const decoder = new TextDecoder()
  const chunks: string[] = []
  for await (const chunk of stream) {
    chunks.push(decoder.decode(chunk, { stream: true }))
    const line = chunks
      .join("")
      .split("\n")
      .find((line) => line.startsWith(prefix))
    if (line) return line
  }
}

// The fixture's child can exit between any liveness check and the kill, so a missing process is not an error.
function kill(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}
