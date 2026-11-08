// Server data, so a client navigation fetches /__bosia/data for this page.
export function load() {
	return { at: Date.now() };
}
