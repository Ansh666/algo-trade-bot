import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import {
  useListPaperAccounts,
  useCreatePaperAccount,
  useResetPaperAccount,
  useListPaperTestRuns,
  useCreatePaperTestRun,
  useStartPaperSession,
  useStopPaperSession,
  useEmergencyStopPaperSession,
  useGetTradingSystemStatus,
  getListPaperAccountsQueryKey,
  getListPaperTestRunsQueryKey,
  getGetTradingSystemStatusQueryKey,
  type PaperTestRunInput,
} from "@workspace/api-client-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { Play, Square, OctagonX, RotateCcw, Plus } from "lucide-react";
import { formatCurrency } from "@/lib/utils";

const accountSchema = z.object({
  name: z.string().min(1, "Name is required").max(100),
  initialBalance: z.coerce.number().min(1000, "Min 1000"),
});

const defaultUniverse = "RELIANCE,TCS,HDFCBANK,INFY,ICICIBANK,HINDUNILVR,SBI,BHARTIARTL,ITC,KOTAKBANK,LT,BAJFINANCE,ASIANPAINT,AXISBANK,MARUTI,SUNPHARMA,TITAN,ULTRACEMCO,WIPRO,TATASTEEL";

const testRunSchema = z.object({
  accountId: z.coerce.number().min(1, "Account ID required"),
  name: z.string().min(1, "Name required").max(100),
  universe: z.string()
    .refine((value) => {
      const symbols = value.split(",").map((item) => item.trim()).filter(Boolean);
      return symbols.length >= 20 && symbols.length <= 25;
    }, "Must be 20-25 symbols"),
  pollIntervalMs: z.coerce.number().min(1000).max(300000),
  maxPositions: z.coerce.number().min(1).max(20),
  maxTrades: z.coerce.number().min(1).max(100),
  riskPerTrade: z.coerce.number().gt(0),
  dailyLossLimit: z.coerce.number().gt(0),
  dailyProfitCap: z.coerce.number().gt(0),
  autoTradingEnabled: z.boolean(),
  sessionEndTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "HH:MM format"),
});

export default function PaperTesting() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const { data: accounts = [], isLoading: isLoadingAccounts } = useListPaperAccounts();
  const { data: testRuns = [], isLoading: isLoadingTestRuns } = useListPaperTestRuns();
  const { data: system } = useGetTradingSystemStatus({
    query: { queryKey: getGetTradingSystemStatusQueryKey(), refetchInterval: 5000 },
  });

  const [selectedAccountId, setSelectedAccountId] = useState<number | "">("");
  const [selectedTestRunId, setSelectedTestRunId] = useState<number | "">("");
  
  const [isCreateAccountOpen, setIsCreateAccountOpen] = useState(false);
  const [isCreateTestRunOpen, setIsCreateTestRunOpen] = useState(false);
  const [isResetOpen, setIsResetOpen] = useState(false);
  const [resetConfirmation, setResetConfirmation] = useState("");

  const createAccount = useCreatePaperAccount();
  const resetAccount = useResetPaperAccount();
  const createTestRun = useCreatePaperTestRun();
  const startSession = useStartPaperSession();
  const stopSession = useStopPaperSession();
  const emergencyStop = useEmergencyStopPaperSession();

  const accountForm = useForm({
    resolver: zodResolver(accountSchema),
    defaultValues: { name: "", initialBalance: 100000 }
  });

  const testRunForm = useForm({
    resolver: zodResolver(testRunSchema),
    defaultValues: {
      accountId: Number(selectedAccountId) || 0,
      name: "",
      universe: defaultUniverse,
      pollIntervalMs: 5000,
      maxPositions: 5,
      maxTrades: 20,
      riskPerTrade: 1000,
      dailyLossLimit: 5000,
      dailyProfitCap: 10000,
      autoTradingEnabled: true,
      sessionEndTime: "15:15"
    }
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: getListPaperAccountsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListPaperTestRunsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetTradingSystemStatusQueryKey() });
  };

  const onAccountSubmit = (data: z.infer<typeof accountSchema>) => {
    createAccount.mutate({ data }, {
      onSuccess: (acc) => {
        toast({ title: "Account created", description: `Account ${acc.name} created successfully.` });
        setIsCreateAccountOpen(false);
        accountForm.reset();
        setSelectedAccountId(acc.id);
        invalidate();
      },
      onError: (err: any) => toast({ variant: "destructive", title: "Error", description: err.message })
    });
  };

  const onTestRunSubmit = (data: z.infer<typeof testRunSchema>) => {
    const payload: PaperTestRunInput = {
      ...data,
      universe: data.universe.split(",").map((item) => item.trim().toUpperCase()).filter(Boolean),
    };
    createTestRun.mutate({ data: payload }, {
      onSuccess: (tr) => {
        toast({ title: "Test run created", description: `Test run ${tr.name} created.` });
        setIsCreateTestRunOpen(false);
        testRunForm.reset();
        setSelectedTestRunId(tr.id);
        invalidate();
      },
      onError: (err: any) => toast({ variant: "destructive", title: "Error", description: err.message })
    });
  };

  const onReset = () => {
    const expectedConfirmation = `RESET PAPER ACCOUNT ${selectedAccountId}`;
    if (!selectedAccountId || resetConfirmation !== expectedConfirmation) return;
    resetAccount.mutate({ id: selectedAccountId, data: { confirmation: resetConfirmation } }, {
      onSuccess: () => {
        toast({ title: "Account reset", description: "Paper account has been reset." });
        setIsResetOpen(false);
        setResetConfirmation("");
        invalidate();
      },
      onError: (err: any) => toast({ variant: "destructive", title: "Error", description: err.message })
    });
  };

  const handleStart = () => {
    if (!selectedAccountId || !selectedTestRunId) return;
    startSession.mutate({ data: { accountId: Number(selectedAccountId), testRunId: Number(selectedTestRunId) } }, {
      onSuccess: () => { toast({ title: "Session started" }); invalidate(); },
      onError: (err: any) => toast({ variant: "destructive", title: "Error", description: err.message })
    });
  };

  const handleStop = () => {
    stopSession.mutate(undefined, {
      onSuccess: () => { toast({ title: "Session stopped" }); invalidate(); },
      onError: (err: any) => toast({ variant: "destructive", title: "Error", description: err.message })
    });
  };

  const handleEmergencyStop = () => {
    emergencyStop.mutate(undefined, {
      onSuccess: () => { toast({ title: "Emergency Stop Activated" }); invalidate(); },
      onError: (err: any) => toast({ variant: "destructive", title: "Error", description: err.message })
    });
  };

  const selectedAccount = accounts.find(a => a.id === Number(selectedAccountId));
  const selectedTestRun = testRuns.find(t => t.id === Number(selectedTestRunId));
  const pendingMutation = createAccount.isPending || resetAccount.isPending || createTestRun.isPending || startSession.isPending || stopSession.isPending || emergencyStop.isPending;

  return (
    <div className="space-y-6 animate-in fade-in duration-500">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between mb-6">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Paper Testing Environment</h2>
          <p className="text-muted-foreground">Configure virtual accounts and simulation test runs.</p>
        </div>
        <Badge variant="destructive" className="w-fit" data-testid="badge-paper-only">PAPER EXECUTION ONLY</Badge>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <Card>
            <CardHeader className="pb-4 flex flex-row items-center justify-between space-y-0">
              <CardTitle>Virtual Accounts</CardTitle>
              <Dialog open={isCreateAccountOpen} onOpenChange={setIsCreateAccountOpen}>
                <DialogTrigger asChild>
                  <Button size="sm" data-testid="button-create-account"><Plus className="w-4 h-4 mr-1" /> New Account</Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Create Paper Account</DialogTitle>
                    <DialogDescription>Create a virtual wallet for paper trading.</DialogDescription>
                  </DialogHeader>
                  <form onSubmit={accountForm.handleSubmit(onAccountSubmit)} className="space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor="acc-name">Account Name</Label>
                      <Input id="acc-name" {...accountForm.register("name")} placeholder="e.g. Test Wallet A" data-testid="input-account-name" />
                      {accountForm.formState.errors.name && <p className="text-xs text-destructive">{accountForm.formState.errors.name.message}</p>}
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="acc-bal">Initial Balance (INR)</Label>
                      <Input id="acc-bal" type="number" {...accountForm.register("initialBalance")} data-testid="input-account-balance" />
                      {accountForm.formState.errors.initialBalance && <p className="text-xs text-destructive">{accountForm.formState.errors.initialBalance.message}</p>}
                    </div>
                    <DialogFooter>
                      <Button type="submit" disabled={pendingMutation} data-testid="submit-create-account">Create Account</Button>
                    </DialogFooter>
                  </form>
                </DialogContent>
              </Dialog>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label>Select Account</Label>
                {isLoadingAccounts ? (
                  <div className="h-9 w-full rounded-md border bg-muted animate-pulse" />
                ) : (
                  <select
                    value={selectedAccountId}
                    onChange={e => setSelectedAccountId(e.target.value ? Number(e.target.value) : "")}
                    className="flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-ring"
                    data-testid="select-account"
                  >
                    <option value="" className="text-muted-foreground">Select an account...</option>
                    {accounts.map(acc => (
                      <option key={acc.id} value={acc.id} className="bg-background text-foreground">
                        {acc.name} - {formatCurrency(acc.initialBalance)}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {selectedAccount && (
                <div className="rounded-md border p-4 space-y-3 bg-card" data-testid={`account-details-${selectedAccount.id}`}>
                  <div className="flex justify-between items-center">
                    <span className="font-semibold">{selectedAccount.name}</span>
                    <Badge variant={selectedAccount.status === 'active' ? 'default' : 'secondary'}>{selectedAccount.status}</Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <span className="text-muted-foreground">Cash Balance:</span>
                    <span className="text-right font-mono">{formatCurrency(selectedAccount.cashBalance)}</span>
                    <span className="text-muted-foreground">Reserved:</span>
                    <span className="text-right font-mono">{formatCurrency(selectedAccount.reservedBalance)}</span>
                    <span className="text-muted-foreground">Realized P&L:</span>
                    <span className="text-right font-mono">{formatCurrency(selectedAccount.realizedPnl)}</span>
                  </div>
                  
                  <Dialog open={isResetOpen} onOpenChange={setIsResetOpen}>
                    <DialogTrigger asChild>
                      <Button variant="outline" size="sm" className="w-full text-destructive border-destructive/30 hover:bg-destructive/10" data-testid="button-reset-account">
                        <RotateCcw className="w-3.5 h-3.5 mr-2" /> Reset Account
                      </Button>
                    </DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Reset Paper Account</DialogTitle>
                        <DialogDescription>
                          This will archive the current account and create a fresh one with the initial balance. All history will be decoupled.
                          <br/><br/>
                          Type <b>{`RESET PAPER ACCOUNT ${selectedAccountId}`}</b> to proceed.
                        </DialogDescription>
                      </DialogHeader>
                      <div className="space-y-4">
                        <Input value={resetConfirmation} onChange={e => setResetConfirmation(e.target.value)} placeholder={`RESET PAPER ACCOUNT ${selectedAccountId}`} data-testid="input-reset-confirm" />
                        <DialogFooter>
                          <Button variant="destructive" disabled={resetConfirmation !== `RESET PAPER ACCOUNT ${selectedAccountId}` || pendingMutation} onClick={onReset} data-testid="submit-reset-account">Reset Account</Button>
                        </DialogFooter>
                      </div>
                    </DialogContent>
                  </Dialog>
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="border-l-4 border-l-success shadow-sm">
            <CardHeader>
              <CardTitle>Session Control</CardTitle>
              <CardDescription>Start or stop execution using the selected configuration.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex justify-between items-center text-sm">
                <span className="text-muted-foreground">System Status</span>
                <Badge variant={system?.sessionActive ? "default" : "outline"} className={system?.sessionActive ? "bg-success text-success-foreground" : ""} data-testid="status-session">
                  {system?.emergencyStopped ? "EMERGENCY STOPPED" : system?.sessionActive ? "ACTIVE" : "STOPPED"}
                </Badge>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <Button 
                  disabled={!selectedAccountId || !selectedTestRunId || system?.sessionActive || pendingMutation} 
                  onClick={handleStart}
                  data-testid="button-start-session"
                >
                  <Play className="w-4 h-4 mr-2" /> START
                </Button>
                <Button 
                  variant="outline" 
                  disabled={!system?.sessionActive || pendingMutation} 
                  onClick={handleStop}
                  data-testid="button-stop-session"
                >
                  <Square className="w-4 h-4 mr-2" /> STOP
                </Button>
              </div>
              <Button 
                variant="destructive" 
                className="w-full" 
                disabled={pendingMutation} 
                onClick={handleEmergencyStop}
                data-testid="button-emergency-stop"
              >
                <OctagonX className="w-4 h-4 mr-2" /> EMERGENCY STOP
              </Button>
            </CardContent>
          </Card>
        </div>

        <div className="space-y-6">
          <Card>
            <CardHeader className="pb-4 flex flex-row items-center justify-between space-y-0">
              <CardTitle>Test Runs</CardTitle>
              <Dialog open={isCreateTestRunOpen} onOpenChange={setIsCreateTestRunOpen}>
                <DialogTrigger asChild>
                  <Button size="sm" data-testid="button-create-testrun"><Plus className="w-4 h-4 mr-1" /> New Test Run</Button>
                </DialogTrigger>
                <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
                  <DialogHeader>
                    <DialogTitle>Configure Test Run</DialogTitle>
                    <DialogDescription>Define parameters, risk limits, and stock universe.</DialogDescription>
                  </DialogHeader>
                  <form onSubmit={testRunForm.handleSubmit(onTestRunSubmit)} className="space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label>Name</Label>
                        <Input {...testRunForm.register("name")} placeholder="e.g. High Volatility V1" data-testid="input-testrun-name" />
                        {testRunForm.formState.errors.name && <p className="text-xs text-destructive">{testRunForm.formState.errors.name.message}</p>}
                      </div>
                      <div className="space-y-2">
                        <Label>Account</Label>
                        <select
                          {...testRunForm.register("accountId")}
                          className="flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-ring"
                          data-testid="select-testrun-account"
                        >
                          <option value="">Select Account</option>
                          {accounts.map(acc => <option key={acc.id} value={acc.id} className="bg-background text-foreground">{acc.name}</option>)}
                        </select>
                        {testRunForm.formState.errors.accountId && <p className="text-xs text-destructive">{testRunForm.formState.errors.accountId.message}</p>}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <Label>Universe (Comma separated, 20-25 symbols)</Label>
                      <Input {...testRunForm.register("universe")} data-testid="input-testrun-universe" />
                      {testRunForm.formState.errors.universe && <p className="text-xs text-destructive">{testRunForm.formState.errors.universe.message}</p>}
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label>Max Positions</Label>
                        <Input type="number" {...testRunForm.register("maxPositions")} data-testid="input-testrun-maxpos" />
                      </div>
                      <div className="space-y-2">
                        <Label>Max Trades/Day</Label>
                        <Input type="number" {...testRunForm.register("maxTrades")} data-testid="input-testrun-maxtrades" />
                      </div>
                      <div className="space-y-2">
                        <Label>Risk Per Trade (INR)</Label>
                        <Input type="number" {...testRunForm.register("riskPerTrade")} data-testid="input-testrun-risk" />
                      </div>
                      <div className="space-y-2">
                        <Label>Daily Loss Limit (INR)</Label>
                        <Input type="number" {...testRunForm.register("dailyLossLimit")} data-testid="input-testrun-losslimit" />
                      </div>
                      <div className="space-y-2">
                        <Label>Daily Profit Cap (INR)</Label>
                        <Input type="number" {...testRunForm.register("dailyProfitCap")} data-testid="input-testrun-profitcap" />
                      </div>
                      <div className="space-y-2">
                        <Label>Poll Interval (ms)</Label>
                        <Input type="number" {...testRunForm.register("pollIntervalMs")} data-testid="input-testrun-poll" />
                      </div>
                      <div className="space-y-2">
                        <Label>Session End Time</Label>
                        <Input type="time" {...testRunForm.register("sessionEndTime")} data-testid="input-testrun-endtime" />
                      </div>
                      <div className="space-y-2 flex items-center justify-between rounded-lg border p-3">
                        <Label>Auto Trading</Label>
                        <Switch 
                          checked={testRunForm.watch("autoTradingEnabled")} 
                          onCheckedChange={(val) => testRunForm.setValue("autoTradingEnabled", val)} 
                          data-testid="switch-testrun-auto" 
                        />
                      </div>
                    </div>

                    <DialogFooter>
                      <Button type="submit" disabled={pendingMutation} data-testid="submit-create-testrun">Create Test Run</Button>
                    </DialogFooter>
                  </form>
                </DialogContent>
              </Dialog>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label>Select Test Run</Label>
                {isLoadingTestRuns ? (
                  <div className="h-9 w-full rounded-md border bg-muted animate-pulse" />
                ) : (
                  <select
                    value={selectedTestRunId}
                    onChange={e => setSelectedTestRunId(e.target.value ? Number(e.target.value) : "")}
                    className="flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-ring"
                    data-testid="select-testrun"
                  >
                    <option value="" className="text-muted-foreground">Select a test run...</option>
                    {testRuns.map(tr => (
                      <option key={tr.id} value={tr.id} className="bg-background text-foreground">
                        {tr.name} ({tr.status})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {selectedTestRun && (
                <div className="rounded-md border p-4 space-y-3 bg-card" data-testid={`testrun-details-${selectedTestRun.id}`}>
                  <div className="flex justify-between items-center">
                    <span className="font-semibold">{selectedTestRun.name}</span>
                    <Badge variant="outline">{selectedTestRun.status}</Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-y-2 gap-x-4 text-sm">
                    <span className="text-muted-foreground">Auto Trading:</span>
                    <span className="text-right font-medium">{selectedTestRun.autoTradingEnabled ? "ON" : "OFF"}</span>
                    <span className="text-muted-foreground">Risk / Trade:</span>
                    <span className="text-right font-mono">{formatCurrency(selectedTestRun.riskPerTrade)}</span>
                    <span className="text-muted-foreground">Max Positions:</span>
                    <span className="text-right font-mono">{selectedTestRun.maxPositions}</span>
                    <span className="text-muted-foreground">Max Loss / Cap:</span>
                    <span className="text-right font-mono text-xs">{formatCurrency(selectedTestRun.dailyLossLimit)} / {formatCurrency(selectedTestRun.dailyProfitCap)}</span>
                  </div>
                  <div className="pt-2 border-t text-xs text-muted-foreground">
                    Universe: {selectedTestRun.universe.slice(0, 5).join(", ")}... ({selectedTestRun.universe.length} symbols)
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
