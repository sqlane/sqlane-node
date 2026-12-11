<!--
The install command under the buttons of the home page's hero, with a button that copies it.
-->
<script setup>
import { onUnmounted, ref } from 'vue';

const COMMAND = 'npm install @sqlane/core';
const copied = ref(false);
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;

async function copy() {
    await navigator.clipboard.writeText(COMMAND);
    copied.value = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
        copied.value = false;
    }, 2000);
}

onUnmounted(() => clearTimeout(timer));
</script>

<template>
    <div class="sqlane-install">
        <code>{{ COMMAND }}</code>
        <button type="button" :aria-label="copied ? 'Copied' : 'Copy the install command'" @click="copy">
            {{ copied ? 'Copied' : 'Copy' }}
        </button>
    </div>
</template>

<style scoped>
.sqlane-install {
    display: inline-flex;
    align-items: center;
    gap: 12px;
    margin-top: 24px;
    padding: 6px 6px 6px 16px;
    border: 1px solid var(--vp-c-divider);
    border-radius: 8px;
    background: var(--vp-c-bg-soft);
}

code {
    font-family: var(--vp-font-family-mono);
    font-size: 14px;
    color: var(--vp-c-text-1);
}

code::before {
    content: '$ ';
    color: var(--vp-c-text-2);
}

button {
    padding: 4px 10px;
    border: 1px solid var(--vp-c-divider);
    border-radius: 6px;
    font-size: 13px;
    font-weight: 500;
    color: var(--vp-c-text-2);
    background: var(--vp-c-bg);
}

button:hover {
    border-color: var(--vp-c-brand-1);
    color: var(--vp-c-text-1);
}
</style>
