workspace {
  model {
    # Unquoted words keep every character but white space
    u = person Müller "Asks, waits" vip
    shop = softwareSystem Shop {
      api = container API "Handles orders" C# "a,b"
      calc = container Calc Counts C++ core+money
      docs = container /orders/{id} team@acme.org .NET
      db = container "DB #1" "50% // full" "SQL, mostly"
    }
    u -> api Asks HTTPS,JSON
    api -> db "reads # rows" SQL async
  }
}
