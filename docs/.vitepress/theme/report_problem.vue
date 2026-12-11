<!--
A link under each page that opens a GitHub issue about it, with the page's title and address filled in.
-->
<script setup>
import { useData, useRoute } from 'vitepress';
import { computed } from 'vue';

const { page, theme } = useData();
const route = useRoute();

const href = computed(() => {
    const title = `Docs: ${page.value.title}`;
    const body = `Page: https://node.sqlane.com${route.path}\n\nWhat is wrong or missing:\n`;

    return `${theme.value.sqlane.repository}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
});
</script>

<template>
    <p class="sqlane-report">
        <a :href="href" target="_blank" rel="noreferrer">Report a problem with this page</a>
    </p>
</template>

<style scoped>
.sqlane-report {
    margin-bottom: 16px;
    font-size: 14px;
    font-weight: 500;
}

a {
    color: var(--vp-c-brand-1);
}

a:hover {
    color: var(--vp-c-brand-2);
}
</style>
