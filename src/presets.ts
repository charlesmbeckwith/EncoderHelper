import type { EncodeRequest } from "./types";

export type EncodePreset = {
  id: string;
  name: string;
  description: string;
  settings: Pick<EncodeRequest, "quality_mode" | "cq" | "target_percent" | "resolution_percent" | "preset">;
};

export const presets: EncodePreset[] = [
  { id: "detail", name: "High detail", description: "CQ 14, original resolution, p5. Quality first; size varies.",
    settings: { quality_mode: "cq", cq: 14, target_percent: 100, resolution_percent: 100, preset: "p5" } },
  { id: "balanced", name: "Everyday", description: "CQ 20, original resolution, p4. A practical starting point.",
    settings: { quality_mode: "cq", cq: 20, target_percent: 70, resolution_percent: 100, preset: "p4" } },
  { id: "compact", name: "Half the size", description: "Target 50% of the retained footage's size. Original resolution, p5.",
    settings: { quality_mode: "target_size", cq: 20, target_percent: 50, resolution_percent: 100, preset: "p5" } },
  { id: "recording", name: "Screen recording", description: "CQ 20, 75% resolution, p4. Crop to the area you want to share.",
    settings: { quality_mode: "cq", cq: 20, target_percent: 70, resolution_percent: 75, preset: "p4" } },
];
