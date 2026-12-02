import type { LinkAppealToDetecterIncident } from "../features/appeals/appealHandlers.js";
import { linkAppealToDetecterIncident } from "../features/detecter/detecterIncidentRepo.js";

// appeals は detecter を直接 import しない。BotContext を組み立てる index.ts が
// この束縛を linkAppealToDetecterIncident に入れる。
export const botLinkAppealToDetecterIncident: LinkAppealToDetecterIncident = linkAppealToDetecterIncident;
