import manifest from "../package.json" with { type: "json" };

export const agentInfo = { name: manifest.name, version: manifest.version };
