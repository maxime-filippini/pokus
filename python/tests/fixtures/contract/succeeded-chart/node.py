import pokus as pk

orders = pk.read("orders")

option = {
    "title": {"text": pk.param("label")},
    "dataset": {"id": orders.name},
    "xAxis": {"type": "category"},
    "yAxis": {},
    "series": [{"type": "bar", "encode": {"x": orders["region"], "y": orders["cents"]}}],
}
pk.chart(option, data={"orders": [orders["region"], orders["cents"]]})
