<script lang="ts">
	import { invalidateAll } from "bosia/client";
	import type { PageProps } from "./$types";
	let { params }: PageProps = $props();

	// The hook sees the cookie on the refresh's data request and redirects to the next step.
	function next() {
		document.cookie = "advance=1; Path=/";
		invalidateAll();
	}
</script>

<section class="mx-auto max-w-2xl space-y-4 px-4 py-10">
	<h1 class="text-2xl font-bold">Step {params.n}</h1>
	<p>Each refresh redirects to the next step; settled steps never add up to a loop.</p>
	<button class="border px-3 py-1 rounded" onclick={next}>Next step</button>
</section>
