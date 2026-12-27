import { listAppealUsageCountsByGuild } from "../features/appeals/appealRepo.js";
import { listModmailUsageCountsByGuild } from "../features/modmail/modmailRepository.js";
import type { TicketUsageQueries } from "../features/tickets/ticketUsageStats.js";

// tickets は modmail・appeals を直接 import しない。BotContext を組み立てる index.ts が
// この束縛を ticketUsageQueries に入れる。
export const botTicketUsageQueries: TicketUsageQueries = {
  listModmailUsageCounts: listModmailUsageCountsByGuild,
  listAppealUsageCounts: (ticketDb, guildId) =>
    listAppealUsageCountsByGuild({ ticketDb }, guildId),
};
