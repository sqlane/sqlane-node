<!-- The comparison chart of performance_poc.md (POC): every library at once, over the matrix of lanes × workers × rate.
     It reads windows.csv (one row per 5 s window), steps.csv (one row per step) and meta.json from `src`. ECharts loads
     only on this page. Two views: one step over time, or every rate of the selection by its steady-state median. -->
<script setup>
import { useData, withBase } from 'vitepress';
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';

const props = defineProps({
    /** The folder of windows.csv, steps.csv and meta.json, under the site's public/ */
    src: { type: String, required: true },
});

const { isDark } = useData();

// The validated categorical slots (dataviz palette), in a fixed order per library, never by rank
const SERIES = {
    light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
    dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
};
const ROLES = ['db', 'redis', 'workers', 'producer'];
const ROLE_NAMES = { total: 'All roles', db: 'PostgreSQL', redis: 'Redis', workers: 'Workers', producer: 'Producer' };

/**
 * @typedef {object} Metric
 * @property {string} label
 * @property {string} unit
 * @property {boolean} [perRole]
 * @property {boolean} [log]
 * @property {(w: any, role: string, s: number) => number} value
 */

/**
 * The metrics: `value` turns one window into a number, `perRole` adds the role selector.
 * @type {Record<string, Metric>}
 */
const METRICS = {
    processed: { label: 'Processed', unit: 'jobs/s', value: (w, _r, s) => w.processed / s },
    enqueued: { label: 'Enqueued', unit: 'jobs/s', value: (w, _r, s) => w.enqueued / s },
    backlog: { label: 'Backlog', unit: 'jobs', log: true, value: w => w.backlog },
    latP50: { label: 'Latency p50', unit: 'ms', log: true, value: w => w.lat_p50_ms },
    latP99: { label: 'Latency p99', unit: 'ms', log: true, value: w => w.lat_p99_ms },
    cpu: { label: 'CPU', unit: '% of one core', perRole: true, log: true, value: (w, r, s) => (sumRole(w, 'cpu_ms', r) / (s * 1000)) * 100 },
    instrPerJob: { label: 'Instructions per job', unit: 'M', perRole: true, log: true, value: (w, r) => (w.processed ? sumRole(w, 'instr', r) / w.processed / 1e6 : Number.NaN) },
    instrPerSecond: { label: 'Instructions per second', unit: 'M/s', perRole: true, log: true, value: (w, r, s) => sumRole(w, 'instr', r) / s / 1e6 },
    netPerJob: { label: 'Network per job', unit: 'kB', perRole: true, log: true, value: (w, r) => (w.processed ? sumRole(w, 'net_bytes', r) / w.processed / 1e3 : Number.NaN) },
    netPerSecond: { label: 'Network', unit: 'MB/s', perRole: true, log: true, value: (w, r, s) => sumRole(w, 'net_bytes', r) / s / 1e6 },
    memory: { label: 'Memory', unit: 'MB', perRole: true, value: (w, r) => sumRole(w, 'mem_bytes', r) / 1e6 },
};

function sumRole(w, prefix, role) {
    if (role !== 'total') {
        return w[`${prefix}_${role}`];
    }

    let sum = 0;

    for (const r of ROLES) {
        sum += w[`${prefix}_${r}`];
    }

    return sum;
}

function parseCsv(text) {
    const [head, ...lines] = text.trim().split('\n');
    const keys = head.split(',');

    return lines.map((line) => {
        const cells = line.split(',');

        return Object.fromEntries(keys.map((k, i) => [k, cells[i] !== '' && !Number.isNaN(Number(cells[i])) ? Number(cells[i]) : cells[i]]));
    });
}

const median = (values) => {
    const sorted = values.filter(v => Number.isFinite(v)).toSorted((a, b) => a - b);

    return sorted.length === 0 ? Number.NaN : sorted[Math.floor(sorted.length / 2)];
};

const fmt = (n) => {
    if (!Number.isFinite(n)) {
        return '—';
    }

    const abs = Math.abs(n);

    if (abs >= 1e6) {
        return `${(n / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
    }

    if (abs >= 1e4) {
        return `${(n / 1e3).toFixed(0)}k`;
    }

    if (abs >= 100) {
        return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
    }

    return n.toLocaleString('en-US', { maximumFractionDigits: abs >= 1 ? 1 : 2 });
};

const meta = shallowRef(null);
const windows = shallowRef([]);
const steps = shallowRef([]);
const failed = ref('');

const view = ref('time');
const lanes = ref(1000);
const workers = ref(1);
const rate = ref(1000);
const metric = ref('processed');
const role = ref('total');

const el = ref(null);
/** @type {import('echarts').ECharts | undefined} */
let chart;
/** @type {typeof import('echarts') | undefined} */
let echarts;
/** @type {ResizeObserver | undefined} */
let observer;

const stepOf = (lib, r = rate.value) => steps.value
    .find(s => s.lib === lib && s.lanes === lanes.value && s.workers === workers.value && s.rate === r);
const windowsOf = (lib, r = rate.value) => windows.value
    .filter(w => w.lib === lib && w.lanes === lanes.value && w.workers === workers.value && w.rate === r);
const steadyOf = (lib, r) => windowsOf(lib, r).filter(w => w.t_s > meta.value.warmupSeconds);
const metricValue = (w, m = metric.value) => METRICS[m].value(w, role.value, meta.value.windowSeconds);

const STATUS = { 'overloaded': 'Overloaded', 'saturated': 'Saturated', 'producer-bound': 'Producer-bound', 'failed': 'Failed', 'skipped': 'Skipped' };

/** The libraries' steps of the selection that are not ok: shown under the chart, as words, not only as marks */
const notes = computed(() => (meta.value
    ? meta.value.libs.flatMap((lib) => {
            const step = stepOf(lib.id);

            return step && step.status !== 'ok' ? [{ name: lib.name, status: STATUS[step.status] ?? step.status, note: step.note }] : [];
        })
    : []));

/** The table under the chart: per library, the steady-state medians of the selected step */
const table = computed(() => (meta.value
    ? meta.value.libs.map((lib) => {
            const step = stepOf(lib.id);
            const steady = steadyOf(lib.id, rate.value);
            const m = key => median(steady.map(w => metricValue(w, key)));

            return {
                name: lib.name,
                mark: lib.laneLimit ? '' : '¹',
                status: step ? (STATUS[step.status] ?? '') : 'Not run',
                processed: m('processed'),
                p50: m('latP50'),
                p99: m('latP99'),
                cpu: m('cpu'),
                instr: m('instrPerJob'),
                net: m('netPerJob'),
                memory: Math.max(...steady.map(w => metricValue(w, 'memory'))),
            };
        })
    : []));

function option() {
    const dark = isDark.value;
    const palette = dark ? SERIES.dark : SERIES.light;
    const text = dark ? '#9da5b4' : '#3c3c43';
    const grid = dark ? '#303030' : '#e7e7e7';
    const spec = METRICS[metric.value];
    const libs = meta.value.libs;
    const series = libs.map((lib, i) => {
        const data = view.value === 'time'
            ? windowsOf(lib.id).map(w => [w.t_s, metricValue(w)])
            : meta.value.rates.flatMap((r) => {
                    const step = stepOf(lib.id, r);

                    if (!step || step.status === 'skipped' || step.status === 'failed') {
                        return [];
                    }

                    return [[r, median(steadyOf(lib.id, r).map(w => metricValue(w)))]];
                });

        return {
            name: lib.name,
            type: 'line',
            data: data.filter(([, y]) => Number.isFinite(y) && (!spec.log || y > 0)),
            color: palette[i],
            lineStyle: { width: lib.id === 'sqlane' ? 3 : 2 },
            symbol: 'circle',
            symbolSize: view.value === 'time' ? 4 : 8,
            showSymbol: view.value !== 'time',
            emphasis: { focus: 'series' },
            z: lib.id === 'sqlane' ? 3 : 2,
        };
    });
    const axis = {
        axisLine: { lineStyle: { color: grid } },
        axisLabel: { color: text },
        splitLine: { lineStyle: { color: grid } },
        nameTextStyle: { color: text },
    };

    return {
        backgroundColor: 'transparent',
        animation: false,
        // ECharts measures text with this font: 'inherit' would measure one font and draw another, so labels overlap
        textStyle: { fontFamily: getComputedStyle(el.value).fontFamily, fontSize: 13 },
        grid: { left: 72, right: 24, top: 72, bottom: 48 },
        legend: { top: 0, itemGap: 16, textStyle: { color: text, fontSize: 13 }, icon: 'roundRect', itemWidth: 14, itemHeight: 4 },
        tooltip: {
            trigger: 'axis',
            axisPointer: { type: 'line' },
            backgroundColor: dark ? '#2c313a' : '#ffffff',
            borderColor: grid,
            textStyle: { color: dark ? '#e2e2dc' : '#1f1f1f' },
            valueFormatter: v => `${fmt(v)} ${spec.unit}`,
        },
        xAxis: view.value === 'time'
            ? { ...axis, type: 'value', name: 'seconds', nameLocation: 'middle', nameGap: 28, min: 0, max: meta.value.stepSeconds, splitLine: { show: false } }
            : { ...axis, type: 'log', logBase: 10, name: 'target jobs/s', nameLocation: 'middle', nameGap: 28, min: 1, max: 100_000, splitLine: { show: false } },
        yAxis: { ...axis, type: spec.log ? 'log' : 'value', name: spec.unit, nameLocation: 'middle', nameGap: 52, axisLabel: { color: text, formatter: v => fmt(v) } },
        series: view.value === 'time' && series.length
            ? series.map((s, i) => (i === 0
                    ? { ...s, markArea: { silent: true, itemStyle: { color: dark ? 'rgb(255 255 255 / 4%)' : 'rgb(0 0 0 / 4%)' }, label: { show: true, color: text, position: 'insideTop', formatter: 'warm-up' }, data: [[{ xAxis: 0 }, { xAxis: meta.value.warmupSeconds }]] } }
                    : s))
            : series,
    };
}

function draw() {
    if (chart && meta.value) {
        chart.setOption(option(), { notMerge: true });
    }
}

onMounted(async () => {
    try {
        const base = withBase(props.src.replace(/\/?$/u, '/'));
        const [m, w, s] = await Promise.all(['meta.json', 'windows.csv', 'steps.csv'].map(f => fetch(base + f).then((r) => {
            if (!r.ok) {
                throw new Error(`${f}: ${r.status}`);
            }

            return f.endsWith('.json') ? r.json() : r.text();
        })));

        meta.value = m;
        windows.value = parseCsv(w);
        steps.value = parseCsv(s);
        echarts = await import('echarts');
        chart = echarts.init(el.value, null, { renderer: 'svg' });
        observer = new ResizeObserver(() => chart?.resize());
        observer.observe(el.value);
        draw();
    } catch (error) {
        failed.value = String(error);
    }
});

onUnmounted(() => {
    observer?.disconnect();
    chart?.dispose();
});

watch([view, lanes, workers, rate, metric, role, isDark], draw);
</script>

<template>
    <div class="perf-chart">
        <p v-if="failed" class="perf-chart-error">The results did not load: {{ failed }}</p>
        <template v-else-if="meta">
            <div class="perf-chart-filters">
                <label>View
                    <select v-model="view">
                        <option value="time">One step over time</option>
                        <option value="rates">Every rate (steady medians)</option>
                    </select>
                </label>
                <label>Lanes
                    <select v-model.number="lanes"><option v-for="l in meta.lanes" :key="l" :value="l">{{ l.toLocaleString('en-US') }}</option></select>
                </label>
                <label>Worker processes
                    <select v-model.number="workers"><option v-for="n in meta.workers" :key="n" :value="n">{{ n }}</option></select>
                </label>
                <label>Target rate
                    <select v-model.number="rate" :disabled="view === 'rates'"><option v-for="r in meta.rates" :key="r" :value="r">{{ r.toLocaleString('en-US') }} jobs/s</option></select>
                </label>
                <label>Metric
                    <select v-model="metric"><option v-for="(m, key) in METRICS" :key="key" :value="key">{{ m.label }}</option></select>
                </label>
                <label>Role
                    <select v-model="role" :disabled="!METRICS[metric].perRole"><option v-for="(name, key) in ROLE_NAMES" :key="key" :value="key">{{ name }}</option></select>
                </label>
            </div>
        </template>
        <div ref="el" class="perf-chart-plot" role="img" :aria-label="meta ? `${METRICS[metric].label} of each library; the table below has the numbers` : 'Loading the results'" />
        <template v-if="meta">
            <ul v-if="view === 'time' && notes.length" class="perf-chart-notes">
                <li v-for="n in notes" :key="n.name"><strong>{{ n.name }}:</strong> {{ n.status }}<template v-if="n.note">, {{ n.note }}</template></li>
            </ul>
            <table class="perf-chart-table">
                <caption>{{ lanes.toLocaleString('en-US') }} lanes, {{ workers }} worker process{{ workers > 1 ? 'es' : '' }}, target {{ rate.toLocaleString('en-US') }} jobs/s: medians of the windows after the warm-up</caption>
                <thead>
                    <tr><th>Library</th><th>Status</th><th>Jobs/s</th><th>p50 ms</th><th>p99 ms</th><th>CPU % core</th><th>Instr./job (M)</th><th>Net/job (kB)</th><th>Peak mem (MB)</th></tr>
                </thead>
                <tbody>
                    <tr v-for="r in table" :key="r.name">
                        <td>{{ r.name }}<sup v-if="r.mark">{{ r.mark }}</sup></td><td>{{ r.status }}</td><td>{{ fmt(r.processed) }}</td><td>{{ fmt(r.p50) }}</td><td>{{ fmt(r.p99) }}</td>
                        <td>{{ fmt(r.cpu) }}</td><td>{{ fmt(r.instr) }}</td><td>{{ fmt(r.net) }}</td><td>{{ fmt(r.memory) }}</td>
                    </tr>
                </tbody>
            </table>
            <p class="perf-chart-footnote">¹ No per-lane limit: global concurrency, at most 256 slots per process. CPU, instructions, network and memory: all roles. <span v-if="meta.synthetic"><strong>Synthetic data (POC): nothing here is measured.</strong></span></p>
        </template>
    </div>
</template>

<style scoped>
.perf-chart-filters {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    margin: 16px 0 8px;
}

.perf-chart-filters label {
    display: flex;
    flex-direction: column;
    font-size: 12px;
    color: var(--vp-c-text-2);
}

.perf-chart-filters select {
    margin-top: 2px;
    padding: 4px 8px;
    border: 1px solid var(--vp-c-border);
    border-radius: 6px;
    background: var(--vp-c-bg-soft);
    color: var(--vp-c-text-1);
    font-size: 14px;
}

.perf-chart-filters select:disabled {
    opacity: 0.5;
}

.perf-chart-plot {
    width: 100%;
    height: 440px;
}

.perf-chart-notes {
    font-size: 13px;
    color: var(--vp-c-text-2);
}

.perf-chart-table {
    font-size: 13px;
    font-variant-numeric: tabular-nums;
}

.perf-chart-table caption {
    caption-side: top;
    text-align: left;
    font-size: 13px;
    color: var(--vp-c-text-2);
    padding-bottom: 4px;
}

.perf-chart-footnote,
.perf-chart-error {
    font-size: 13px;
    color: var(--vp-c-text-2);
}
</style>
