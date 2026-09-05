import {
  getGetDashboardQueryKey,
  getGetTradingSystemStatusQueryKey,
  getGetWalletQueryKey,
  getListOrdersQueryKey,
  getListPositionsQueryKey,
  getListRecentModelPredictionsQueryKey,
  getListRecentPaperFillsQueryKey,
  getListRecentStrategyDecisionsQueryKey,
  getListTradesQueryKey,
  getGetTodaySessionQueryKey,
  useEmergencyStopPaperSession,
  useGetDashboard,
  useGetTradingSystemStatus,
  useGetWallet,
  useListOrders,
  useListPositions,
  useListRecentModelPredictions,
  useListRecentPaperFills,
  useListRecentStrategyDecisions,
  useListTrades,
  useStartPaperSession,
  useStopPaperSession,
  useTestMarketDataProvider,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, getPnlColor } from "@/lib/utils";
import { AlertTriangle, DatabaseZap, OctagonX, Play, Square, Wifi } from "lucide-react";

const polling = { refetchInterval: 10_000, refetchOnWindowFocus: true };

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Data is currently unavailable. Check provider credentials and try again.";
}

export default function Dashboard() {
  const queryClient = useQueryClient();
  const dashboardQuery = useGetDashboard({ query: { queryKey: getGetDashboardQueryKey(), ...polling } });
  const systemQuery = useGetTradingSystemStatus({ query: { queryKey: getGetTradingSystemStatusQueryKey(), ...polling } });
  const walletQuery = useGetWallet({ query: { queryKey: getGetWalletQueryKey(), ...polling } });
  const positionsQuery = useListPositions({ query: { queryKey: getListPositionsQueryKey(), ...polling } });
  const ordersQuery = useListOrders({ limit: 5 }, { query: { queryKey: getListOrdersQueryKey({ limit: 5 }), ...polling } });
  const tradesQuery = useListTrades({ limit: 5 }, { query: { queryKey: getListTradesQueryKey({ limit: 5 }), ...polling } });
  const decisionsQuery = useListRecentStrategyDecisions({ limit: 5 }, { query: { queryKey: getListRecentStrategyDecisionsQueryKey({ limit: 5 }), ...polling } });
  const predictionsQuery = useListRecentModelPredictions({ limit: 5 }, { query: { queryKey: getListRecentModelPredictionsQueryKey({ limit: 5 }), ...polling } });
  const fillsQuery = useListRecentPaperFills({ limit: 5 }, { query: { queryKey: getListRecentPaperFillsQueryKey({ limit: 5 }), ...polling } });
  const providerTest = useTestMarketDataProvider();
  const startPaper = useStartPaperSession();
  const stopPaper = useStopPaperSession();
  const emergencyStop = useEmergencyStopPaperSession();

  const refreshTradingData = () => {
    [
      getGetDashboardQueryKey(), getGetTodaySessionQueryKey(), getGetTradingSystemStatusQueryKey(),
      getGetWalletQueryKey(), getListPositionsQueryKey(), getListOrdersQueryKey({ limit: 5 }),
      getListTradesQueryKey({ limit: 5 }), getListRecentStrategyDecisionsQueryKey({ limit: 5 }),
      getListRecentModelPredictionsQueryKey({ limit: 5 }), getListRecentPaperFillsQueryKey({ limit: 5 }),
    ].forEach((queryKey) => queryClient.invalidateQueries({ queryKey }));
  };

  const system = systemQuery.data;
  const wallet = walletQuery.data ?? dashboardQuery.data?.wallet;
  const latestDecision = decisionsQuery.data?.[0];
  const latestPrediction = predictionsQuery.data?.[0];
  const totalVirtual = wallet
    ? wallet.availableBalance + wallet.reservedBalance + wallet.unrealizedPnl + wallet.realizedUnsettledPnl
    : 0;
  const netPnl = wallet ? wallet.realizedUnsettledPnl + wallet.unrealizedPnl : 0;
  const pendingMutation = providerTest.isPending || startPaper.isPending || stopPaper.isPending || emergencyStop.isPending;

  return (
    <div className="space-y-6 animate-in fade-in duration-500">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Paper Trading Mission Control</h2>
          <p className="text-muted-foreground">Market-driven simulation only. Real-money execution is permanently disabled.</p>
        </div>
        <div className="flex flex-col items-end gap-2">
          <div className="flex gap-2">
            <Badge variant="outline" className="border-primary text-primary" data-testid="badge-market-data">LIVE MARKET DATA</Badge>
            <Badge variant="destructive" data-testid="badge-execution-status">PAPER EXECUTION</Badge>
          </div>
          {system?.streamingStatus === 'unavailable' && system?.transport === 'rest_polling' && (
            <Badge variant="secondary" className="bg-warning text-warning-foreground border-warning" data-testid="badge-streaming-fallback">
              STREAMING UNAVAILABLE / REST POLLING FALLBACK
            </Badge>
          )}
        </div>
      </div>

      {(systemQuery.isError || dashboardQuery.isError || walletQuery.isError) && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          {errorMessage(systemQuery.error ?? dashboardQuery.error ?? walletQuery.error)}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="border-l-4 border-l-primary shadow-sm">
          <CardHeader className="pb-2"><CardTitle className="flex items-center gap-2"><Wifi className="h-4 w-4" /> Market Data Provider</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex justify-between"><span className="text-muted-foreground">Provider</span><b>{system?.provider ?? "Unavailable"}</b></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Environment</span><Badge variant="outline">{system?.demo ? "DEMO" : "LIVE DATA"}</Badge></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Provider status</span><span className={providerTest.data?.connected ? "text-success font-semibold" : "text-muted-foreground"}>{providerTest.data ? providerTest.data.connected ? "CONNECTED" : "UNAVAILABLE" : "NOT TESTED"}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Readiness</span><span className={system?.marketLoopRunning ? "text-success font-semibold" : "text-warning font-semibold"}>{system?.marketLoopRunning ? "READY / LOOP RUNNING" : "NOT READY"}</span></div>
            <p className="border-t pt-2 text-xs text-muted-foreground">Last message: {providerTest.data?.message ?? "Provider not tested in this browser session."}</p>
            {providerTest.isError && <p className="text-xs text-destructive">{errorMessage(providerTest.error)}</p>}
            <Button size="sm" variant="outline" className="w-full" disabled={pendingMutation} onClick={() => providerTest.mutate(undefined, { onSuccess: refreshTradingData })} data-testid="button-test-provider">
              <DatabaseZap className="mr-2 h-3.5 w-3.5" /> {providerTest.isPending ? "TESTING..." : "TEST CONNECTIVITY"}
            </Button>
          </CardContent>
        </Card>

        <Card className="border-l-4 border-l-success shadow-sm">
          <CardHeader className="pb-2"><CardTitle>Paper Execution</CardTitle><CardDescription>All submitted orders are simulated.</CardDescription></CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex justify-between"><span className="text-muted-foreground">Status</span><Badge variant={system?.sessionActive ? "success" : "outline"}>{system?.emergencyStopped ? "EMERGENCY STOPPED" : system?.sessionActive ? "ACTIVE" : "STOPPED"}</Badge></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Open positions</span><b>{positionsQuery.data?.length ?? 0}</b></div>
            <div className="grid grid-cols-2 gap-2">
              <Button size="sm" disabled={pendingMutation || system?.sessionActive} onClick={() => startPaper.mutate({}, { onSuccess: refreshTradingData })} data-testid="button-start-paper"><Play className="mr-1 h-3.5 w-3.5" /> START</Button>
              <Button size="sm" variant="outline" disabled={pendingMutation || !system?.sessionActive} onClick={() => stopPaper.mutate(undefined, { onSuccess: refreshTradingData })} data-testid="button-stop-paper"><Square className="mr-1 h-3.5 w-3.5" /> STOP</Button>
            </div>
            <Button size="sm" variant="destructive" className="w-full" disabled={pendingMutation} onClick={() => emergencyStop.mutate(undefined, { onSuccess: refreshTradingData })} data-testid="button-emergency-stop"><OctagonX className="mr-1 h-3.5 w-3.5" /> EMERGENCY STOP</Button>
            {(startPaper.isError || stopPaper.isError || emergencyStop.isError) && <p className="text-xs text-destructive">{errorMessage(startPaper.error ?? stopPaper.error ?? emergencyStop.error)}</p>}
          </CardContent>
        </Card>

        <Card className="border-l-4 border-l-info shadow-sm">
          <CardHeader className="pb-2"><CardTitle>Virtual Balance & P&amp;L</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <span className="text-muted-foreground">Total virtual</span><b className="text-right font-mono">{formatCurrency(totalVirtual)}</b>
            <span className="text-muted-foreground">Available / invested</span><b className="text-right font-mono">{wallet ? `${formatCurrency(wallet.availableBalance)} / ${formatCurrency(wallet.reservedBalance)}` : "—"}</b>
            <span className="text-muted-foreground">Reserved</span><b className="text-right font-mono">{wallet ? formatCurrency(wallet.reservedBalance) : "—"}</b>
            <span className="text-muted-foreground">Realized / unrealized</span><b className={`text-right font-mono ${getPnlColor(netPnl)}`}>{wallet ? `${formatCurrency(wallet.realizedUnsettledPnl)} / ${formatCurrency(wallet.unrealizedPnl)}` : "—"}</b>
            <span className="text-muted-foreground">Net P&amp;L / trades</span><b className={`text-right font-mono ${getPnlColor(netPnl)}`}>{formatCurrency(netPnl)} / {dashboardQuery.data?.todayTradeCount ?? 0}</b>
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card><CardHeader className="pb-2"><CardTitle>Model &amp; Strategy</CardTitle></CardHeader><CardContent className="space-y-2 text-sm">
          <p><span className="text-muted-foreground">Model version / score: </span>{latestPrediction ? <b>{latestPrediction.modelVersion} / {latestPrediction.confidence.toFixed(1)}</b> : "No prediction available"}</p>
          <p><span className="text-muted-foreground">Strategy action / score / regime: </span>{latestDecision ? <b className="uppercase">{latestDecision.action} / {latestDecision.score.toFixed(1)} / {latestDecision.regime}</b> : "No decision available"}</p>
          <p><span className="text-muted-foreground">Latest risk decision: </span>{latestDecision?.reason ?? "No risk rationale available."}</p>
        </CardContent></Card>
        <Card><CardHeader className="pb-2"><CardTitle>Open Paper Positions</CardTitle></CardHeader><CardContent className="space-y-1 text-sm">
          {positionsQuery.isError ? <p className="text-destructive">{errorMessage(positionsQuery.error)}</p> : positionsQuery.data?.length ? positionsQuery.data.slice(0, 4).map((position) => <div key={position.id} className="flex justify-between"><b>{position.symbol} × {position.quantity}</b><span className={getPnlColor(position.unrealizedPnl)}>{formatCurrency(position.unrealizedPnl)}</span></div>) : <p className="text-muted-foreground">No open paper positions.</p>}
        </CardContent></Card>
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <ActivityTable title="Recent Paper Fills" headers={["Symbol", "Side", "Qty", "Price"]} error={fillsQuery.error} rows={(fillsQuery.data ?? []).map((fill) => [fill.symbol, fill.side.toUpperCase(), String(fill.quantity), formatCurrency(fill.price)])} />
        <ActivityTable title="Recent Orders" headers={["Symbol", "Side", "Qty", "Status"]} error={ordersQuery.error} rows={(ordersQuery.data ?? []).map((order) => [order.symbol, order.side.toUpperCase(), String(order.quantity), order.status.replace("_", " ")])} />
        <ActivityTable title="Recent Trades" headers={["Symbol", "Qty", "P&L", "Exit"]} error={tradesQuery.error} rows={(tradesQuery.data ?? []).map((trade) => [trade.symbol, String(trade.quantity), formatCurrency(trade.pnl), trade.exitReason.replace("_", " ")])} />
      </div>
    </div>
  );
}

function ActivityTable({ title, headers, rows, error }: { title: string; headers: string[]; rows: string[][]; error: unknown }) {
  return <Card className="overflow-hidden"><CardHeader className="py-3"><CardTitle className="text-base">{title}</CardTitle></CardHeader><CardContent className="p-0">
    {error ? <p className="p-4 text-sm text-destructive">{errorMessage(error)}</p> : <Table><TableHeader><TableRow>{headers.map((header) => <TableHead key={header}>{header}</TableHead>)}</TableRow></TableHeader><TableBody>{rows.length ? rows.map((row, index) => <TableRow key={`${row[0]}-${index}`}>{row.map((cell, cellIndex) => <TableCell key={cellIndex} className={cellIndex === 0 ? "font-semibold" : ""}>{cell}</TableCell>)}</TableRow>) : <TableRow><TableCell colSpan={headers.length} className="h-20 text-center text-muted-foreground">No data available.</TableCell></TableRow>}</TableBody></Table>}
  </CardContent></Card>;
}