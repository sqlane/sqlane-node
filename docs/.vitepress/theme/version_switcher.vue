<!--
The major of this build, and a switch to the other majors of docs/versions.json. Each major is a separate build, the
newest at / and the others at /v<major>/ (scripts/build_site.js), so the switch is a full page load: to the same page
in the other major when it has one, else to its home (the root 404.html sends a missing page there).
-->
<script setup>
import { useData } from 'vitepress';
import { computed } from 'vue';

const { site, theme } = useData();
const major = computed(() => theme.value.sqlane.major);
const versions = computed(() => theme.value.sqlane.versions);
const latest = computed(() => Math.max(...versions.value));

/** @param {Event} event */
function go(event) {
    const target = Number(/** @type {HTMLSelectElement} */ (event.target).value);
    const page = globalThis.location.pathname.slice(site.value.base.length);

    const base = target === latest.value ? '/' : `/v${target}/`;

    globalThis.location.href = `${base}${page}${globalThis.location.hash}`;
}
</script>

<template>
    <div class="sqlane-version">
        <select v-if="versions.length > 1" :value="major" aria-label="Version of the docs" @change="go">
            <option v-for="v in versions" :key="v" :value="v">v{{ v }}{{ v === latest ? ' (latest)' : '' }}</option>
        </select>
        <span v-else title="Docs version">v{{ major }}</span>
    </div>
</template>

<style scoped>
.sqlane-version {
    display: flex;
    align-items: center;
    margin-left: 12px;
    font-size: 13px;
    font-weight: 500;
    color: var(--vp-c-text-2);
}

select {
    padding: 2px 6px;
    border: 1px solid var(--vp-c-divider);
    border-radius: 6px;
    background: var(--vp-c-bg-soft);
    color: var(--vp-c-text-1);
    cursor: pointer;
}

select:hover {
    border-color: var(--vp-c-brand-1);
}
</style>
