import { exec } from "child_process";
import * as os from "os";

export interface ActivePort {
  port: number;
  pid: number;
  processName: string;
  protocol: "TCP" | "UDP";
  brand?: string;
  ip?: string;
}

let cachedProcessMap: Map<number, string> | null = null;
let lastCacheTime = 0;
const CACHE_TTL_MS = 10000;

const BRAND_PORTS: Record<number, string> = {
  5173: "vite",
  4200: "angular",
  80: "http",
  443: "https",
  5432: "postgres",
  27017: "mongodb",
  3306: "mysql",
  6379: "redis",
};

const BRAND_PATTERNS: [string[], string][] = [
  [["vite"], "vite"],
  [["react"], "react"],
  [["vue"], "vue"],
  [["angular"], "angular"],
  [["node", "deno", "bun"], "node"],
  [["django"], "django"],
  [["fastapi"], "fastapi"],
  [["uvicorn"], "uvicorn"],
  [["flask"], "flask"],
  [["python", "gunicorn"], "python"],
  [["postgres", "pg_"], "postgres"],
  [["mongo"], "mongodb"],
  [["mysql", "mariadb"], "mysql"],
  [["redis"], "redis"],
  [["docker", "containerd"], "docker"],
  [["java"], "java"],
  [["php"], "php"],
  [["sinatra"], "sinatra"],
  [["ruby", "rails"], "ruby"],
];

function getBrandForPort(
  port: number,
  processName: string,
): string | undefined {
  if (BRAND_PORTS[port]) {
    return BRAND_PORTS[port];
  }
  const lowerProcess = processName.toLowerCase();
  if (lowerProcess === "go" || lowerProcess === "go.exe") {
    return "go";
  }
  for (const [keywords, brand] of BRAND_PATTERNS) {
    if (keywords.some((keyword) => lowerProcess.includes(keyword))) {
      return brand;
    }
  }
  return undefined;
}

function getProcessMap(
  cmd: string,
  parseStdout: (stdout: string, map: Map<number, string>) => void,
): Promise<Map<number, string>> {
  const now = Date.now();
  if (cachedProcessMap && now - lastCacheTime < CACHE_TTL_MS) {
    return Promise.resolve(cachedProcessMap);
  }

  return new Promise((resolve) => {
    const processMap = new Map<number, string>();
    exec(cmd, (error, stdout) => {
      if (!error && stdout) {
        parseStdout(stdout, processMap);
      }
      cachedProcessMap = processMap;
      lastCacheTime = Date.now();
      resolve(processMap);
    });
  });
}

function addPortEntry(
  portsMap: Map<string, ActivePort>,
  address: string,
  pid: number,
  protocol: "TCP" | "UDP",
  processName: string,
): void {
  const lastColonIndex = address.lastIndexOf(":");
  if (lastColonIndex === -1) return;

  const port = parseInt(address.substring(lastColonIndex + 1), 10);
  if (isNaN(port) || port === 0) return;

  const key = `${protocol}-${port}`;
  if (!portsMap.has(key)) {
    portsMap.set(key, {
      port,
      pid,
      processName,
      protocol,
      brand: getBrandForPort(port, processName),
      ip: address.substring(0, lastColonIndex),
    });
  }
}

async function discoverWindows(): Promise<ActivePort[]> {
  const processMap = await getProcessMap(
    "tasklist /FO CSV /NH",
    (stdout, map) => {
      for (const line of stdout.split("\n")) {
        const parts = line.split('","');
        if (parts.length >= 2) {
          const name = parts[0].replace(/"/g, "").trim();
          const pid = parseInt(parts[1].replace(/"/g, "").trim(), 10);
          if (!isNaN(pid)) {
            map.set(pid, name);
          }
        }
      }
    },
  );
  return new Promise((resolve) => {
    exec("netstat -ano", (error, stdout) => {
      if (error || !stdout) {
        resolve([]);
        return;
      }
      const portsMap = new Map<string, ActivePort>();
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("TCP") && !trimmed.startsWith("UDP")) continue;

        const tokens = trimmed.split(/\s+/);
        if (tokens.length >= 4) {
          const protocol = tokens[0] as "TCP" | "UDP";
          const isTcp = protocol === "TCP";
          const state = isTcp ? tokens[3] : "LISTENING";
          const pid = parseInt(isTcp ? tokens[4] : tokens[3], 10);

          if ((isTcp && state !== "LISTENING") || isNaN(pid)) continue;

          addPortEntry(
            portsMap,
            tokens[1],
            pid,
            protocol,
            processMap.get(pid) || "Unknown",
          );
        }
      }
      resolve(Array.from(portsMap.values()).sort((a, b) => a.port - b.port));
    });
  });
}

async function discoverUnix(): Promise<ActivePort[]> {
  const processMap = await getProcessMap("ps -eo pid,comm", (stdout, map) => {
    const lines = stdout.split("\n");
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\d+)\s+(.+)$/);
      if (match) {
        const pid = parseInt(match[1], 10);
        const name = match[2];
        map.set(pid, name.substring(name.lastIndexOf("/") + 1));
      }
    }
  });
  return new Promise((resolve) => {
    exec("lsof -iTCP -sTCP:LISTEN -P -n", (error, stdout) => {
      if (error || !stdout) {
        resolve([]);
        return;
      }
      const portsMap = new Map<string, ActivePort>();
      const lines = stdout.split("\n");
      for (let i = 1; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;

        const tokens = trimmed.split(/\s+/);
        if (tokens.length >= 9) {
          const pid = parseInt(tokens[1], 10);
          if (isNaN(pid)) continue;

          addPortEntry(
            portsMap,
            tokens[8],
            pid,
            "TCP",
            processMap.get(pid) || tokens[0],
          );
        }
      }
      resolve(Array.from(portsMap.values()).sort((a, b) => a.port - b.port));
    });
  });
}

export function discoverActivePorts(): Promise<ActivePort[]> {
  return os.platform() === "win32" ? discoverWindows() : discoverUnix();
}

export function killProcess(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const isWindows = os.platform() === "win32";
    const cmd = isWindows ? `taskkill /F /T /PID ${pid}` : `kill -9 -${pid}`;

    exec(cmd, (error) => {
      if (error) {
        if (!isWindows) {
          exec(`kill -9 ${pid}`, (fallbackError) => {
            if (fallbackError) reject(fallbackError);
            else resolve();
          });
        } else {
          reject(error);
        }
      } else {
        resolve();
      }
    });
  });
}

const SYSTEM_PROCESSES = new Set([
  "system",
  "svchost.exe",
  "lsass.exe",
  "spoolsv.exe",
  "services.exe",
  "wininit.exe",
  "jhi_service.exe",
  "ss_conn_service.exe",
  "ss_conn_service2.exe",
  "alg.exe",
  "smss.exe",
  "csrss.exe",
  "searchhost.exe",
  "startmenuexperiencehost.exe",
  "dashost.exe",
  "fontdrvhost.exe",
  "code.exe",
  "code",
]);

const SYSTEM_PORTS = new Set([135, 137, 138, 139, 445]);

export function isSystemPort(port: number, processName: string): boolean {
  return (
    SYSTEM_PROCESSES.has(processName.toLowerCase()) ||
    SYSTEM_PORTS.has(port) ||
    port >= 49152
  );
}

export function matchesSearch(
  port: ActivePort,
  query: string,
  tunnelUrl?: string,
): boolean {
  const trimmed = query?.trim().toLowerCase();
  if (!trimmed) return true;
  const rawTokens = trimmed.split(/\s+/);

  const tokens =
    rawTokens.length > 1
      ? rawTokens.filter((t) => t !== "port" && t !== "pid")
      : rawTokens;

  const portStr = port.port.toString();
  const pidStr = port.pid.toString();
  const procName = port.processName.toLowerCase();
  const protocol = port.protocol.toLowerCase();
  const brand = (port.brand || "").toLowerCase();
  const ip = (port.ip || "").toLowerCase();
  const tunnel = (tunnelUrl || "").toLowerCase();

  return tokens.every((token) => {
    const cleanToken = token
      .replace(/^(?:port|pid)[:=]/i, "")
      .replace(/^[:#]/, "")
      .trim();

    const targetToMatch = cleanToken || token;

    return (
      portStr.includes(targetToMatch) ||
      pidStr.includes(targetToMatch) ||
      procName.includes(targetToMatch) ||
      protocol.includes(token) ||
      brand.includes(token) ||
      ip.includes(token) ||
      tunnel.includes(token)
    );
  });
}

