<script lang="ts">
	import type { PageProps } from "./$types";
	let { params }: PageProps = $props();
</script>

<section class="mx-auto max-w-2xl space-y-4 px-4 py-10">
	<h1 class="text-2xl font-bold">Hop {params.side}</h1>
	<p>/a's data request redirects to /b, and /b's back to /a.</p>
</section>
