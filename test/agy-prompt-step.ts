/** What agy's database has for a prompt: `CortexStep` field 19 (user input), field 3 (one item per block), field 1 (text). */
export function promptStep(...texts: readonly string[]): Buffer {
	const field = (no: number, value: Buffer): Buffer => {
		const head = [(no << 3) | 2];
		const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
		return Buffer.concat([Buffer.from([...(no < 16 ? head : varint(head[0]!)), ...varint(value.length)]), value]);
	};
	return field(19, Buffer.concat(texts.map((text) => field(3, field(1, Buffer.from(text))))));
}
