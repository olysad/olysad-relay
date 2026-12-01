"use client";

import { useEffect, useState } from "react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";

export interface DayDatum {
  day: string;
  calls: number;
  total_tokens: number;
}

export interface ModelDatum {
  model: string;
  calls: number;
  total_tokens: number;
}

const num = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n);

/** 每日调用：柱状图 */
export function DailyChart({ data }: { data: DayDatum[] }) {
  if (!data.length) return <p className="dim">暂无数据</p>;
  const hasCalls = data.some((d) => d.calls > 0);

  return (
    <div style={{ width: "100%", height: 220 }}>
      <ResponsiveContainer>
        <BarChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: -12 }} barCategoryGap="20%">
          <CartesianGrid stroke="#f0f2f4" vertical={false} />
          <XAxis
            dataKey="day"
            tickFormatter={(d: string) => d.slice(5)}
            tick={{ fontSize: 10, fill: "#656d76" }}
            tickLine={false}
            axisLine={{ stroke: "#d8dee4" }}
          />
          <YAxis
            allowDecimals={false}
            tick={{ fontSize: 10, fill: "#656d76" }}
            tickLine={false}
            axisLine={false}
            width={42}
          />
          <Tooltip
            cursor={{ fill: "rgba(74,125,255,.06)" }}
            contentStyle={{ fontSize: 12, borderRadius: 6, border: "1px solid #d8dee4" }}
            formatter={(v, name) => [name === "调用次数" ? String(v) : num(Number(v)), name as string]}
            labelFormatter={(d) => String(d)}
          />
          <Bar dataKey="calls" name="调用次数" fill="#4a7dff" radius={[3, 3, 0, 0]} maxBarSize={48} />
        </BarChart>
      </ResponsiveContainer>
      {!hasCalls && <p className="dim" style={{ textAlign: "center", margin: "4px 0 0" }}>这段时间还没有调用</p>}
    </div>
  );
}

/** 按模型：横向条形图，按调用次数降序。条目多时只显示前 10 个 */
export function ModelChart({ data }: { data: ModelDatum[] }) {
  if (!data.length) return <p className="dim">暂无数据</p>;
  const top = [...data].sort((a, b) => b.calls - a.calls).slice(0, 10);
  const height = Math.max(120, top.length * 36 + 24);

  return (
    <div style={{ width: "100%", height }}>
      <ResponsiveContainer>
        <BarChart data={top} layout="vertical" margin={{ top: 4, right: 16, bottom: 0, left: 8 }} barCategoryGap="18%">
          <CartesianGrid stroke="#f0f2f4" horizontal={false} />
          <XAxis
            type="number"
            allowDecimals={false}
            tick={{ fontSize: 10, fill: "#656d76" }}
            tickLine={false}
            axisLine={{ stroke: "#d8dee4" }}
          />
          <YAxis
            type="category"
            dataKey="model"
            width={130}
            tick={{ fontSize: 11, fill: "#1f2328" }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            cursor={{ fill: "rgba(74,125,255,.06)" }}
            contentStyle={{ fontSize: 12, borderRadius: 6, border: "1px solid #d8dee4" }}
            formatter={(v, name) => [name === "调用次数" ? String(v) : num(Number(v)), name as string]}
          />
          <Bar dataKey="calls" name="调用次数" fill="#4a7dff" radius={[0, 3, 3, 0]} maxBarSize={22} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * 图 / 表 切换。
 * 表格与图表都由 React 渲染，数据来自同一个 relay:stats 事件，避免两套逻辑打架。
 * Recharts 依赖浏览器尺寸，SSR 时给空容器，挂载后再画，避免首帧尺寸为 0。
 */
export function ChartWithTable({
  chart,
  table,
}: {
  chart: (visible: boolean) => React.ReactNode;
  table: React.ReactNode;
}) {
  const [view, setView] = useState<"chart" | "table">("chart");
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  return (
    <div>
      <div className="viewtabs">
        <button type="button" className={view === "chart" ? "on" : ""} onClick={() => setView("chart")}>
          图表
        </button>
        <button type="button" className={view === "table" ? "on" : ""} onClick={() => setView("table")}>
          表格
        </button>
      </div>
      <div style={{ display: view === "chart" ? "block" : "none" }}>{chart(mounted)}</div>
      <div style={{ display: view === "table" ? "block" : "none" }}>{table}</div>
    </div>
  );
}

export interface StatsPayload {
  by_day?: DayDatum[];
  by_model?: ModelDatum[];
}

const fmt = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n);

function DailyTable({ data }: { data: DayDatum[] }) {
  if (!data.length) return <p className="dim">暂无数据</p>;
  return (
    <table>
      <thead><tr><th>日期</th><th>调用</th><th>tokens</th></tr></thead>
      <tbody>
        {[...data].reverse().map((d) => (
          <tr key={d.day}>
            <td>{d.day}</td>
            <td>{d.calls}</td>
            <td>{fmt(d.total_tokens)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ModelTable({ data }: { data: ModelDatum[] }) {
  if (!data.length) return <p className="dim">暂无数据</p>;
  const sorted = [...data].sort((a, b) => b.calls - a.calls);
  return (
    <table>
      <thead><tr><th>模型</th><th>调用</th><th>tokens</th></tr></thead>
      <tbody>
        {sorted.map((m) => (
          <tr key={m.model}>
            <td>{m.model}</td>
            <td>{m.calls}</td>
            <td>{fmt(m.total_tokens)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 控制台里的两组图：原生脚本 fetch 到数据后派发 relay:stats，这里监听并重绘 */
export function StatsCharts({ kind }: { kind: "daily" | "model" }) {
  const [stats, setStats] = useState<StatsPayload>({});

  useEffect(() => {
    const onStats = (e: Event) => setStats((e as CustomEvent<StatsPayload>).detail ?? {});
    window.addEventListener("relay:stats", onStats);
    return () => window.removeEventListener("relay:stats", onStats);
  }, []);

  if (kind === "daily") {
    const data = stats.by_day ?? [];
    return (
      <ChartWithTable
        chart={(visible) => (visible ? <DailyChart data={data} /> : null)}
        table={<DailyTable data={data} />}
      />
    );
  }

  const data = stats.by_model ?? [];
  return (
    <ChartWithTable
      chart={(visible) => (visible ? <ModelChart data={data} /> : null)}
      table={<ModelTable data={data} />}
    />
  );
}
