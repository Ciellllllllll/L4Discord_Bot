export type VcRankPeriod = "day" | "week" | "month" | "all";

export type VcRankEntry = {
  userId: string;
  seconds: number;
};

export interface VcRankingRepository {
  getRanking(guildId: string, period: VcRankPeriod): Promise<VcRankEntry[]>;
}
