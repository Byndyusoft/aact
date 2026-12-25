workspace {
  !identifiers hierarchical
  model {
    orders = softwareSystem "Orders" {
      container "API" "Takes orders"
      db = container "DB"
    }
    billing = softwareSystem "Billing" {
      container "API" "Sends invoices"
      db = container "DB"
    }
    softwareSystem "Mail"
    orders.db -> billing.db "copies"
  }
}
