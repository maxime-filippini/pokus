import pokus as pk

orders = pk.read("orders")
regions = pk.read("regions")

pk.write(orders.join(regions, on="region"), "joined")
