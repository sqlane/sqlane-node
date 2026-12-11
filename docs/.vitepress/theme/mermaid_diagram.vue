<!-- A ```mermaid block (config.js, mermaidDiagrams). The page shows its source until mermaid has drawn it, and mermaid
     loads only on a page with a diagram: it is about 1.5 MB with its diagram types. It redraws when the theme toggles. -->
<script setup>
import { useData } from 'vitepress';
import { onMounted, ref, useId, watch } from 'vue';

const props = defineProps({
    /** The source of the diagram, encoded with encodeURIComponent */
    graph: { type: String, required: true },
});

const { isDark } = useData();
// An id of the SVG, which mermaid also puts in CSS selectors
const id = `mermaid-${useId().replaceAll(/[^\w-]/gu, '-')}`;
const source = decodeURIComponent(props.graph);
const svg = ref('');

async function draw() {
    const { default: mermaid } = await import('mermaid');

    mermaid.initialize({ startOnLoad: false, theme: isDark.value ? 'dark' : 'default' });
    svg.value = (await mermaid.render(id, source)).svg;
}

onMounted(draw);
watch(isDark, draw);
</script>

<template>
    <div v-if="svg" class="sqlane-diagram" v-html="svg" />
    <pre v-else class="sqlane-diagram"><code>{{ source }}</code></pre>
</template>
