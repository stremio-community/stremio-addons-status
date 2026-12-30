import pino, { type LoggerOptions } from "pino";

const nodeEnv = process.env.NODE_ENV;
const development = nodeEnv !== "production" && nodeEnv !== "test";

const defaultLevel = nodeEnv === "production" ? "info" : nodeEnv === "test" ? "silent" : "debug";
const options: LoggerOptions = { level: process.env.LOG_LEVEL || defaultLevel };

/**
 * Central pino logger.
 * Outside development it writes one JSON object per line, which the cluster ships to Loki with `level` as a string, so `| json | addon="..."` filters a probe's trace.
 * LOG_LEVEL=debug adds every probe step to it.
 */
export const logger = pino(
  development
    ? {
        ...options,
        // Resolved by name at runtime, so the production image, which installs no dev dependencies, never loads it.
        transport: {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "SYS:standard",
            ignore: "pid,hostname,addon",
            messageFormat: "{if addon}[{addon}] {end}{msg}",
          },
        },
      }
    : {
        ...options,
        timestamp: pino.stdTimeFunctions.isoTime,
        formatters: { level: (label) => ({ level: label }) },
      },
);

export type Logger = typeof logger;
