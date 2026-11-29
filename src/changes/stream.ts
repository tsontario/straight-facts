/**
 * Reads `stream` as text, or, if it runs past `limit` bytes, stops reading, calls
 * `overflow` (which should stop whatever writes it), and gives undefined. For output a
 * sandbox or its work can make arbitrarily large.
 */
export async function readCapped(stream: ReadableStream<Uint8Array>, limit: number, overflow: () => void): Promise<string | undefined> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			overflow();
			await reader.cancel();
			return undefined;
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}
