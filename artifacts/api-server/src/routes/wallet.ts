import { Router, type IRouter } from "express";
import { desc } from "drizzle-orm";
import { db, paperAccountsTable, paperLedgerTable, positionsTable, tradingSessionsTable } from "@workspace/db";
import { and, inArray, eq, isNotNull } from "drizzle-orm";
import {
  GetWalletResponse,
  ListWalletLedgerQueryParams,
  ListWalletLedgerResponse,
} from "@workspace/api-zod";
import { normalizeApiData } from "../lib/api-serialize";

const router: IRouter = Router();

function todayStart(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

router.get("/wallet", async (req, res): Promise<void> => {
  const [account] = await db.select().from(paperAccountsTable).where(eq(paperAccountsTable.status, "active")).orderBy(desc(paperAccountsTable.id)).limit(1);
  const allocatedBalance = parseFloat(account?.initialBalance?.toString() ?? "0");

  // Get active positions to compute reserved and unrealized
  const activePositions = await db
    .select()
    .from(positionsTable)
    .where(and(
      inArray(positionsTable.status, [
        "entry_submitted",
        "entry_filled",
        "stop_submitted",
        "protected",
        "trailing_active",
        "exit_submitted",
      ]), isNotNull(positionsTable.paperOrderId), eq(positionsTable.accountId, account?.id ?? -1)
    ));

  const investedBalance = activePositions.reduce(
    (sum, p) => sum + parseFloat(p.positionValue?.toString() ?? "0"),
    0
  );
  const unrealizedPnl = activePositions.reduce(
    (sum, p) => sum + parseFloat(p.unrealizedPnl?.toString() ?? "0"),
    0
  );

  // Get today's session for daily PnL
  const today = new Date().toISOString().slice(0, 10);
  const [session] = await db
    .select()
    .from(tradingSessionsTable)
    .where(eq(tradingSessionsTable.date, today))
    .orderBy(desc(tradingSessionsTable.id))
    .limit(1);

  const realizedUnsettledPnl = parseFloat(account?.realizedPnl?.toString() ?? "0");
  const settledBalance = parseFloat(account?.cashBalance?.toString() ?? "0");
  const reservedBalance = parseFloat(account?.reservedBalance?.toString() ?? "0");
  const availableBalance = settledBalance - reservedBalance;
  const withdrawableBalance = Math.max(0, availableBalance);
  const dailyPnl = parseFloat(session?.realizedPnl?.toString() ?? "0") + unrealizedPnl;
  const dailyPnlPercent = allocatedBalance > 0 ? (dailyPnl / allocatedBalance) * 100 : 0;

  const wallet = {
    allocatedBalance,
    availableBalance,
    reservedBalance,
    unrealizedPnl,
    realizedUnsettledPnl,
    settledBalance,
    withdrawableBalance,
    dailyPnl,
    dailyPnlPercent,
    cashBalance: settledBalance,
    investedBalance,
    equity: settledBalance + unrealizedPnl,
    realizedPnl: realizedUnsettledPnl,
  };

  res.json(GetWalletResponse.parse(normalizeApiData(wallet)));
});

router.get("/wallet/ledger", async (req, res): Promise<void> => {
  const params = ListWalletLedgerQueryParams.safeParse(req.query);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const limit = params.data.limit ?? 50;

  const entries = await db
    .select()
    .from(paperLedgerTable)
    .orderBy(desc(paperLedgerTable.createdAt))
    .limit(limit);

  const legacyType = (type: string) => type === "reserve" ? "position_reserved" : type === "release" ? "position_released" : type === "pnl" ? "profit_recorded" : "allocation_created";
  res.json(ListWalletLedgerResponse.parse(normalizeApiData(entries.map((entry) => ({
    id: entry.id, type: legacyType(entry.type), amount: entry.amount, description: entry.description,
    runningBalance: entry.balanceAfter, createdAt: entry.createdAt,
  })))));
});

export default router;
