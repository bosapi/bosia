<script lang="ts">
	import { invalidateAll } from "bosia/client";
</script>

<section class="mx-auto max-w-2xl space-y-4 px-4 py-10">
	<h1 class="text-2xl font-bold">Loop</h1>
	<p>Every data request for this page redirects back to it.</p>
	<button class="border px-3 py-1 rounded" onclick={() => invalidateAll()}>Refresh data</button>
</section>
