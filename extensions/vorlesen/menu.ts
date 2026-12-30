import { getSelectListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SelectList, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface Setting {
	id: string;
	group: string;
	label: string;
	state?: string;
	description: string;
}

export function pickSetting(ui: ExtensionContext["ui"], title: string, rows: Setting[], focus?: string) {
	return ui.custom<string | undefined>((tui, theme, keys, done) => {
		const labelWidth = Math.max(...rows.map(row => visibleWidth(row.label)));
		const items = rows.map(({ id, group, label, state }, index) => ({
			value: id,
			label: (rows[index + 1]?.group === group ? "├─ " : "└─ ") + label
				+ (state ? " ".repeat(labelWidth - visibleWidth(label) + 2) + state : ""),
		}));
		const list = new SelectList(items, items.length, getSelectListTheme());
		if (focus) list.setSelectedIndex(rows.findIndex(row => row.id === focus));
		list.onSelect = item => done(item.value);
		list.onCancel = () => done(undefined);
		const hint = `↑↓ navigate · ${keys.getKeys("tui.select.confirm").join("/")} select · ${keys.getKeys("tui.select.cancel").join("/")} close`;
		let targets: (number | undefined)[] = [];
		return {
			capturesViewportInput: list.capturesViewportInput,
			invalidate: () => list.invalidate(),
			render(columns) {
				const lines: { text: string; index?: number }[] = [];
				const selected = list.getSelectedItem()?.value;
				let cursor = 0;
				list.render(columns).forEach((text, index) => {
					const row = rows[index]!;
					if (row.group !== rows[index - 1]?.group) {
						lines.push({ text: theme.fg("accent", theme.bold("  " + row.group)) });
					}
					if (row.id === selected) cursor = lines.length;
					lines.push({ text, index });
				});
				const height = Math.max(1, tui.terminal.rows - 5);
				const top = Math.max(0, Math.min(cursor - Math.floor(height / 2), lines.length - height));
				const visible = lines.slice(top, top + height);
				targets = [undefined, ...visible.map(line => line.index)];
				const detail = rows.find(row => row.id === selected)!.description;
				return [theme.bold(title), ...visible.map(line => line.text), theme.fg("muted", "  " + detail), theme.fg("dim", hint)]
					.map(line => truncateToWidth(line, columns));
			},
			handleInput(data) {
				list.handleInput(data === "j" ? "\x1b[B" : data === "k" ? "\x1b[A" : data);
				tui.requestRender();
			},
			handleMouse(event) {
				if (event.type === "wheel") return list.handleMouse(event);
				const index = targets[event.y];
				if (index !== undefined) return list.handleMouse({ ...event, y: index });
			},
		};
	}, { blocked: { kind: "question", message: title } });
}
