[[processors.starlark]]
  namepass = ["switch_system", "switch_cpu", "switch_if", "switch_sensor", "switch_storage"]
  source = '''
ROW_TAGS = ["index", "ifname", "descr", "nos"]
TEMP_HINTS = ["temp", "ambient", "pch ", "sodimm", "pmic", "drive "]

def point(src, name, value, labels):
    m = Metric(name)
    for k, v in src.tags.items():
        if k not in ROW_TAGS:
            m.tags[k] = v
    for k, v in labels.items():
        m.tags[k] = v
    m.fields["value"] = value
    m.time = src.time
    return m

def rate(src, field):
    v = src.fields.get(field)
    if v == None:
        return None
    key = "rate|" + src.tags.get("hostname", "") + "|" + src.tags.get("index", "") + "|" + field
    prev = state.get(key)
    state[key] = [v, src.time]
    if prev == None:
        return None
    dv = v - prev[0]
    dt = (src.time - prev[1]) / 1e9
    if dv < 0 or dt <= 0:
        return None
    return dv / dt

def scaled(value, precision):
    factor = 1.0
    for _ in range(precision if precision >= 0 else -precision):
        factor = factor * 10
    return value / factor if precision >= 0 else value * factor

def system(m, out):
    for field, metric in [
        ("uptime_network", "switch_uptime_network_seconds"),
        ("uptime_hardware", "switch_uptime_hardware_seconds"),
    ]:
        ticks = m.fields.get(field)
        if ticks != None:
            out.append(point(m, metric, ticks / 100, {}))

def cpu(m, out):
    key = "cpu|" + m.tags.get("hostname", "")
    sample = m.fields.get("load")
    acc = state.get(key)
    if acc != None and acc["time"] != m.time:
        if acc["n"] > 0:
            mean = point(m, "switch_cpu_utilization_percent", acc["sum"] / acc["n"], {})
            mean.time = acc["time"]
            out.append(mean)
        acc = None
    if acc == None:
        acc = {"time": m.time, "sum": 0, "n": 0}
    if sample != None:
        acc["sum"] = acc["sum"] + sample
        acc["n"] = acc["n"] + 1
    state[key] = acc

def interface(m, out):
    name = m.tags.get("ifname", "")
    lowered = name.lower()
    if name == "" or lowered.startswith("lo") or lowered.startswith("null"):
        return
    labels = {"interface": name}
    for field, metric, factor in [
        ("hc_in_octets", "switch_interface_bits_in", 8),
        ("hc_out_octets", "switch_interface_bits_out", 8),
        ("in_errors", "switch_interface_errors_in", 1),
        ("out_errors", "switch_interface_errors_out", 1),
        ("in_discards", "switch_interface_discards_in", 1),
        ("out_discards", "switch_interface_discards_out", 1),
    ]:
        per_second = rate(m, field)
        if per_second != None:
            out.append(point(m, metric, per_second * factor, labels))
    if m.fields.get("high_speed") != None:
        out.append(point(m, "switch_interface_speed_bps", m.fields["high_speed"] * 1000000, labels))
    for field, metric in [
        ("oper_status", "switch_interface_oper_status"),
        ("admin_status", "switch_interface_admin_status"),
        ("type", "switch_interface_type"),
    ]:
        if m.fields.get(field) != None:
            out.append(point(m, metric, m.fields[field], labels))

def sensor(m, out):
    descr = m.tags.get("descr", "")
    raw = m.fields.get("value")
    if descr == "" or raw == None:
        return
    d = descr.lower()
    value = scaled(raw, m.fields.get("precision", 0))
    labels = {"sensor_name": descr}
    temp = any([h in d for h in TEMP_HINTS]) or d == "pcb" or (d.startswith("asic") and len(d) > 4 and d[4].isdigit())
    fan = "tachometer" in d
    if temp:
        out.append(point(m, "switch_temperature_celsius", value, labels))
    if fan:
        metric = "switch_fan_speed_percent" if m.tags.get("nos") == "nvos" else "switch_fan_speed_rpm"
        out.append(point(m, metric, value, labels))
    if "voltage" in d:
        out.append(point(m, "switch_voltage_volts", value, labels))
    if "power" in d:
        out.append(point(m, "switch_power_watts", value, labels))
    if "current" in d or "bias" in d:
        out.append(point(m, "switch_current_amperes", value, labels))
    status = m.fields.get("status")
    if (temp or fan) and status != None:
        out.append(point(m, "switch_sensor_status", status, labels))

def storage(m, out):
    kind = str(m.fields.get("type", ""))
    if kind.endswith(".25.2.1.4"):
        names = ["switch_filesystem_total_bytes", "switch_filesystem_used_bytes", "switch_filesystem_utilization_percent"]
        labels = {"filesystem": m.tags.get("descr", "")}
    elif kind.endswith(".25.2.1.2"):
        names = ["switch_memory_total_bytes", "switch_memory_used_bytes", "switch_memory_utilization_percent"]
        labels = {"memory_pool": m.tags.get("descr", "")}
    else:
        return
    units = m.fields.get("units", 0)
    size = m.fields.get("size", 0)
    used = m.fields.get("used", 0)
    out.append(point(m, names[0], units * size, labels))
    out.append(point(m, names[1], units * used, labels))
    if size > 0:
        out.append(point(m, names[2], used / size * 100, labels))

HANDLERS = {
    "switch_system": system,
    "switch_cpu": cpu,
    "switch_if": interface,
    "switch_sensor": sensor,
    "switch_storage": storage,
}

def apply(metric):
    out = []
    HANDLERS[metric.name](metric, out)
    return out
'''
