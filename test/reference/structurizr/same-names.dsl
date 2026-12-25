workspace {
  model {
    orders = softwareSystem "Orders" {
      container "API" "Takes orders"
      odb = container "DB"
    }
    billing = softwareSystem "Billing" {
      container "API" "Sends invoices"
      API = container "Gateway"
    }
    API -> odb "reads"
  }
}
