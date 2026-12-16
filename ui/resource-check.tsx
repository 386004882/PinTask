import { useRef, useState } from 'react';
import type { RiskMetrics } from '../src/protocol';

export function ResourceCheck({ locked, isLocked }: { locked: boolean; isLocked(): boolean }) {
  const [running, setRunning] = useState(false);
  const busy = useRef(false);
  const [result, setResult] = useState('');
  async function sample() {
    if (busy.current || locked || isLocked()) return;
    busy.current = true;
    setRunning(true);
    try {
      const first = await window.pinTask.readRiskMetrics();
      const signature = (value: RiskMetrics) => JSON.stringify(value.pins.map(pin => [pin.id, pin.visible]));
      const samples: RiskMetrics[] = [];
      for (let index = 0; index < 30; index++) {
        await new Promise(resolve => window.setTimeout(resolve, 1000));
        const next = await window.pinTask.readRiskMetrics();
        if (signature(next) !== signature(first)) throw new Error('Pin visibility changed during sampling');
        samples.push(next);
        setResult(`采样中：${index + 1} / 30`);
      }
      const cpu = samples.map(value => value.processes.reduce((sum, process) => sum + process.cpuPercent, 0));
      const memory = samples.map(value => value.processes.reduce((sum, process) => sum + process.workingSetKiB, 0) / 1024);
      if ([...cpu, ...memory].some(value => !Number.isFinite(value) || value < 0)) throw new Error('Invalid resource sample');
      const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
      setResult(JSON.stringify({
        visiblePins: samples[0].pins.filter(pin => pin.visible).length,
        cpuPercentSumMean: mean(cpu), cpuPercentSumMax: Math.max(...cpu),
        workingSetMiBMean: mean(memory), workingSetMiBMax: Math.max(...memory), samples,
      }, null, 2));
    } catch (error) {
      console.error('PinTask resource sampling failed', error);
      setResult('资源采样失败，请重试；不把本次结果作为有效采样。');
    } finally { busy.current = false; setRunning(false); }
  }
  return <details className="developer-check">
    <summary>本地资源检查</summary>
    <p className="muted">解码后静置至少 10 秒再采样。每秒一次，共 30 次；采样时不改变贴图数量或显隐。</p>
    <button id="sample-metrics" disabled={running || locked} onClick={() => void sample()}>采样 30 秒</button>
    <pre id="metrics" role="status">{result}</pre>
  </details>;
}
