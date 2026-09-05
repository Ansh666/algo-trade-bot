import type { Features } from "./analysis";
import { logger } from "../lib/logger";

export type Prediction = { direction: "long" | "short" | "flat"; confidence: number; modelVersion: string; isHeuristic: boolean };
export interface ModelInference { predict(symbol: string, features: Features): Promise<Prediction>; }
export class HttpModelInference implements ModelInference {
  constructor(private readonly url: string, private readonly token = process.env.MODEL_SERVICE_TOKEN) {}
  async predict(symbol: string, features: Features): Promise<Prediction> {
    const response = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, body: JSON.stringify({ symbol, features }), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Model service failed (${response.status})`);
    const value = await response.json() as Partial<Prediction>;
    if (!["long", "short", "flat"].includes(value.direction ?? "") || !Number.isFinite(value.confidence)) throw new Error("Invalid model prediction");
    const prediction = { direction: value.direction!, confidence: value.confidence!, modelVersion: value.modelVersion ?? "remote-unknown", isHeuristic: false } as const;
    logger.info({ symbol, modelVersion: prediction.modelVersion, direction: prediction.direction, confidence: prediction.confidence }, "Model prediction completed");
    return prediction;
  }
}
export class HeuristicModelInference implements ModelInference {
  async predict(symbol: string, f: Features): Promise<Prediction> {
    const edge = (f.ema9 - f.ema21) / f.ema21;
    const prediction: Prediction = { direction: Math.abs(edge) < 0.001 ? "flat" : edge > 0 ? "long" : "short", confidence: Math.min(0.8, 0.5 + Math.abs(edge) * 20), modelVersion: "heuristic-demo-v1", isHeuristic: true };
    logger.info({ symbol, modelVersion: prediction.modelVersion, direction: prediction.direction, confidence: prediction.confidence }, "Heuristic demo prediction completed");
    return prediction;
  }
}
export const getModelInference = (): ModelInference => process.env.MODEL_SERVICE_URL ? new HttpModelInference(process.env.MODEL_SERVICE_URL) : new HeuristicModelInference();