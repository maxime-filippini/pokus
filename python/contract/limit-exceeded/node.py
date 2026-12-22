import time

import pokus as pk

orders = pk.read("orders")
print(f"read {orders.height} orders")

time.sleep(60)
pk.write(orders, "late_orders")
